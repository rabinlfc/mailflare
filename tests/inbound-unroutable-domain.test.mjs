import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { once } from "node:events";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import nodemailer from "nodemailer";
import relay from "../deploy/cloudflare-email-relay/src/index.ts";

// Mail that will not be stored must not be acknowledged as delivered. The real relay Worker, /api/inbound, the
// Email app's receiving code, the SMTP listener and what the Worker's email handler calls run here against a migrated
// database.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const directory = mkdtempSync(join(root, "node_modules", "mailflare-unroutable-"));
after(() => rmSync(directory, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
			export { startSmtpListener } from "./server/runtime/smtp.ts";
			export { getDb } from "./src/db/index.ts";
			export { domains } from "./src/db/schema/index.ts";
			export { addDomainForUser, dnsSkippedUpdate } from "./src/lib/domains/service.ts";
			export { EXTERNAL_ZONE_ID } from "./src/lib/domains/external.ts";
			export { handleIncomingMail, processInboundMessage } from "./src/lib/email/incoming-service.ts";
			export { adaptCloudflareMessage } from "./extensions/plugin-email-cloudflare/src/inbound.ts";
			export { POST } from "./src/app/api/inbound/route.ts";
		`,
		resolveDir: root,
		sourcefile: "unroutable-entry.ts",
	},
	outfile: join(directory, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node24",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	logLevel: "silent",
	alias: { "next/headers": "next/headers.js", "next/server": "next/server.js", "cloudflare:workers": "./server/runtime/cloudflare-workers.ts" },
	plugins: [{
		name: "mocks",
		setup(builder) {
			// The registry would bundle every plugin; the Email app's own service is what it returns for this name.
			builder.onResolve({ filter: /^@\/lib\/apps\/registers$/ }, ({ importer }) => (importer.endsWith("incoming-service.ts") ? { path: "registers", namespace: "mock" } : undefined));
			builder.onLoad({ filter: /^registers$/, namespace: "mock" }, () => ({ loader: "js", resolveDir: root, contents: `
				import { incomingMail } from "./extensions/plugin-app-email/src/system/lib/incoming/index.ts";
				import { isEmailAppOn } from "@/lib/apps/mail-app";
				export async function getService(env, name) { return name === "mail.incoming.v1" && await isEmailAppOn(env) ? incomingMail : null; }
			` }));
			// SPF/DKIM lookups would hit the network; the verdicts do not matter here.
			builder.onResolve({ filter: /^\.\/smtp-auth$/ }, () => ({ path: "smtp-auth", namespace: "mock" }));
			builder.onLoad({ filter: /^smtp-auth$/, namespace: "mock" }, () => ({ loader: "js", contents: "export async function verifySmtpAuthentication() { return undefined; }" }));
		},
	}],
});
const { SqliteDatabase, applyMigrations, startSmtpListener, getDb, domains, addDomainForUser, dnsSkippedUpdate, EXTERNAL_ZONE_ID, handleIncomingMail, adaptCloudflareMessage, processInboundMessage, POST } =
	await import(pathToFileURL(join(directory, "entry.mjs")).href);
const { eq } = await import("drizzle-orm");

const relayEnv = { MAILFLARE_URL: "https://mail.example.com", INBOUND_WEBHOOK_SECRET: "secret" };

async function fixture(t) {
	for (const method of ["log", "info", "warn", "error"]) t.mock.method(console, method, () => {});
	const database = new SqliteDatabase(":memory:");
	t.after(() => database.db.close());
	await applyMigrations(database, join(root, "drizzle/migrations"));
	database.db.exec(`
		INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, created_at) VALUES ('admin', 'owner@one.test', 'hash', 'Owner', 'admin', 1, 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('one', 'admin', 'one.test', 'manual', 'active', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('me', 'admin', 'one', 'me', 1), ('all', 'admin', 'one', 'all', 1);
	`);
	const objects = new Map();
	const queued = [];
	const env = {
		DB: database,
		MAILFLARE_RUNTIME: "node",
		INBOUND_WEBHOOK_SECRET: "secret",
		BUCKET: {
			put: async (key, value) => { objects.set(key, value); },
			get: async (key) => objects.has(key) ? { arrayBuffer: async () => objects.get(key) } : null,
			head: async (key) => objects.has(key) ? {} : null,
			delete: async (key) => { objects.delete(key); },
		},
		INBOUND_QUEUE: { send: async (payload) => { queued.push(payload); } },
	};
	globalThis.__mailflareNodeEnv = env;
	t.after(() => { delete globalThis.__mailflareNodeEnv; });

	const responses = [];
	// The relay reaches the server through the route itself, so signing and status handling are the real ones.
	t.mock.method(globalThis, "fetch", async (url, init) => {
		assert.equal(String(url), "https://mail.example.com/api/inbound", "nothing else is fetched");
		const response = await POST(new Request(url, init));
		responses.push(response.status);
		return response;
	});

	const throughRelay = (message) => relay.email(message, relayEnv);
	/** What worker.ts does with a live message from Cloudflare Email Routing. */
	const throughWorker = (message) => handleIncomingMail(env, adaptCloudflareMessage(message));

	/** What the sender's server sees: `accepted`, `bounced` (permanent) or `deferred` (it retries). */
	async function deliver(to, subject = "hi", extra = {}, through = throughRelay) {
		const lines = Object.entries(extra).map(([name, value]) => `${name}: ${value}\r\n`).join("");
		const text = `From: a@ext.test\r\nTo: ${to}\r\nSubject: ${subject}\r\nMessage-ID: <${subject}@ext.test>\r\n${lines}\r\nbody\r\n`;
		const outcome = { result: "accepted", forwarded: [] };
		try {
			await through({
				from: "a@ext.test",
				to,
				rawSize: text.length,
				raw: new Response(text).body,
				headers: new Headers({ from: "a@ext.test", subject, ...extra }),
				setReject: (reason) => Object.assign(outcome, { result: "bounced", reason }),
				forward: async (destination) => { outcome.forwarded.push(destination); },
			});
		} catch {
			outcome.result = "deferred";
		}
		return outcome;
	}

	/** Runs the queue, then lists what reached a mailbox. */
	async function stored() {
		while (queued.length) await processInboundMessage(env, queued.shift());
		return database.db.prepare("SELECT mailbox_id, subject FROM messages ORDER BY subject").all().map((row) => `${row.mailbox_id}:${row.subject}`);
	}

	return { env, database, objects, queued, responses, deliver, deliverToWorker: (to, subject, extra) => deliver(to, subject, extra, throughWorker), stored };
}

const inboundObjects = (objects) => [...objects.keys()].filter((key) => !key.startsWith("relay-seen/"));

test("relay: mail for a domain added with Skip DNS setup is deferred, and the retry arrives once setup is confirmed", async (t) => {
	const { env, database, objects, queued, responses, deliver, stored } = await fixture(t);
	const { domain } = await addDomainForUser(env, "admin", "skipped.test", { skipDns: true });
	assert.equal(domain.status, "pending");
	database.db.prepare("INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('skipped', 'admin', ?, 'admin', 1)").run(domain.id);

	assert.equal((await deliver("admin@skipped.test")).result, "deferred");
	assert.deepEqual(responses, [503]);
	assert.equal(queued.length, 0);
	assert.deepEqual(inboundObjects(objects), [], "no raw copy is left behind");

	await getDb(env).update(domains).set(dnsSkippedUpdate(domain, false)).where(eq(domains.id, domain.id));
	// A retry is a new request with a new timestamp; inside the same second the replay guard would defer it once more.
	t.mock.method(Date, "now", () => 1_900_000_000_000);
	assert.equal((await deliver("admin@skipped.test")).result, "accepted");
	assert.deepEqual(await stored(), ["skipped:hi"]);
});

test("relay: mail for a domain this installation does not manage bounces", async (t) => {
	const { objects, queued, responses, deliver } = await fixture(t);
	assert.deepEqual(await deliver("someone@unmanaged.test"), { result: "bounced", reason: "Relay access denied", forwarded: [] });
	assert.deepEqual(responses, [200], "a reject decision, which every deployed relay understands");
	assert.equal(queued.length, 0);
	assert.deepEqual(inboundObjects(objects), []);
});

test("relay: a pending row that never receives here bounces instead of being retried for days", async (t) => {
	const { database, deliver } = await fixture(t);
	// The placeholder behind a connected outside account, and a domain that is only sent from.
	database.db.prepare("INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('ext', 'admin', 'outside.test', ?, 'pending', 1)").run(EXTERNAL_ZONE_ID);
	database.db.prepare("INSERT INTO domains (id, user_id, hostname, zone_id, status, send_as, created_at) VALUES ('snd', 'admin', 'sendonly.test', 'manual', 'pending', 1, 1)").run();
	assert.equal((await deliver("me@outside.test")).result, "bounced");
	assert.equal((await deliver("me@sendonly.test")).result, "bounced");
});

test("relay: normal delivery, catch-all, forward and reject rules on an active domain are unchanged", async (t) => {
	const { database, deliver, stored } = await fixture(t);
	assert.equal((await deliver("me@one.test", "direct")).result, "accepted");
	assert.equal((await deliver('Me "x" <ME@One.Test>', "display-name")).result, "accepted");

	database.db.exec(`
		INSERT INTO routing_rules (id, user_id, domain_id, scope, mailbox_id, pattern, match_field, match_operator, match_value, action, forward_to, reject_reason, enabled, priority, created_at) VALUES
			('blocked', 'admin', 'one', 'domain', NULL, 'blocked@one.test', 'recipient', 'exact', 'blocked@one.test', 'reject', NULL, 'No mail here', 1, 30, 1),
			('team', 'admin', 'one', 'domain', NULL, 'team@one.test', 'recipient', 'exact', 'team@one.test', 'forward', 'team@elsewhere.test', NULL, 1, 20, 1),
			('any', 'admin', 'one', 'domain', 'all', '*', 'recipient', 'contains', '*', 'store', NULL, NULL, 1, 10, 1);
	`);
	assert.equal((await deliver("anything@one.test", "catch-all")).result, "accepted");
	assert.deepEqual(await deliver("team@one.test", "forwarded"), { result: "accepted", forwarded: ["team@elsewhere.test"] });
	assert.deepEqual(await deliver("blocked@one.test", "blocked"), { result: "bounced", reason: "No mail here", forwarded: [] });
	assert.deepEqual(await stored(), ["all:catch-all", "me:direct", "me:display-name"]);
});

test("relay: DMARC report mail is taken on a pending domain, as the report reader does not look at the status", async (t) => {
	const { database, queued, deliver } = await fixture(t);
	database.db.exec(`
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('rep', 'admin', 'reports.test', 'manual', 'pending', 1);
		INSERT INTO domain_deliverability (domain_id, reports_enabled, updated_at) VALUES ('rep', 1, 1);
	`);
	assert.equal((await deliver("mailflare-reports@reports.test")).result, "accepted");
	assert.equal(queued.length, 1);
	assert.equal((await deliver("someone@reports.test")).result, "deferred");
});

test("relay: a domain check that fails still stores the mail, so it is held while a migration is pending", async (t) => {
	const { database, queued, deliver } = await fixture(t);
	database.db.exec("ALTER TABLE domains DROP COLUMN send_as");
	assert.equal((await deliver("me@one.test")).result, "accepted");
	assert.equal(queued.length, 1);
});

test("relay: with the Email app off its own refusal still comes first", async (t) => {
	const { env, database, deliver } = await fixture(t);
	await addDomainForUser(env, "admin", "skipped.test", { skipDns: true });
	database.db.exec("INSERT INTO plugin_states (plugin_id, enabled, updated_at) VALUES ('app-email', 0, 1)");
	const outcome = await deliver("admin@skipped.test");
	assert.equal(outcome.result, "bounced");
	assert.match(outcome.reason, /Email app is switched off/);
});

/** A newsletter to any address of one.test is kept; it can only be recognised by its headers. */
const NEWSLETTER_RULE = `INSERT INTO routing_rules (id, user_id, domain_id, scope, mailbox_id, pattern, match_field, match_operator, match_value, action, enabled, priority, created_at)
	VALUES ('news', 'admin', 'one', 'domain', 'all', 'bulk', 'mail_type', 'exact', 'bulk', 'store', 1, 10, 1)`;
const BULK = { "List-Unsubscribe": "<https://ext.test/u>", "List-Id": "<news.ext.test>", Precedence: "bulk" };

test("relay: an address that does not exist on an active domain bounces, and so does a disabled mailbox", async (t) => {
	const { database, objects, queued, deliver } = await fixture(t);
	database.db.exec("INSERT INTO mailboxes (id, user_id, domain_id, local_part, disabled, created_at) VALUES ('off', 'admin', 'one', 'off', 1, 1)");
	assert.deepEqual(await deliver("typo@one.test"), { result: "bounced", reason: "Mailbox unavailable", forwarded: [] });
	assert.deepEqual(await deliver("off@one.test"), { result: "bounced", reason: "Mailbox unavailable", forwarded: [] });
	assert.equal(queued.length, 0);
	assert.deepEqual(inboundObjects(objects), []);
});

test("relay: a rule that reads the headers still catches mail for an address that does not exist", async (t) => {
	const { database, deliver, stored } = await fixture(t);
	database.db.exec(NEWSLETTER_RULE);
	assert.equal((await deliver("typo@one.test", "newsletter", BULK)).result, "accepted");
	assert.equal((await deliver("typo@one.test", "personal")).result, "bounced");
	assert.deepEqual(await stored(), ["all:newsletter"]);
});

async function smtpClient(t, env) {
	const server = startSmtpListener(env, { sendRaw: async () => true }, { port: 0, host: "127.0.0.1", maxSize: 1e6, hostname: "mx.test", tls: null });
	t.after(() => server.close());
	if (!server.server.listening) await once(server.server, "listening");
	return nodemailer.createTransport({ host: "127.0.0.1", port: server.server.address().port, secure: false, ignoreTLS: true });
}

test("SMTP: an address that does not exist is refused at RCPT TO unless a catch-all takes it", async (t) => {
	const { env, database, stored } = await fixture(t);
	const transport = await smtpClient(t, env);
	const info = await transport.sendMail({ from: "a@ext.test", to: ["me@one.test", "typo@one.test"], subject: "before", text: "body" });
	assert.deepEqual(info.accepted, ["me@one.test"]);
	assert.match(info.rejectedErrors[0].response, /^550 Mailbox unavailable/);
	assert.equal(info.rejectedErrors[0].command, "RCPT TO");

	database.db.exec(`INSERT INTO routing_rules (id, user_id, domain_id, scope, mailbox_id, pattern, match_field, match_operator, match_value, action, enabled, priority, created_at)
		VALUES ('any', 'admin', 'one', 'domain', 'all', '*', 'recipient', 'contains', '*', 'store', 1, 10, 1)`);
	assert.deepEqual((await transport.sendMail({ from: "a@ext.test", to: "typo@one.test", subject: "catch-all", text: "body" })).accepted, ["typo@one.test"]);
	assert.deepEqual(await stored(), ["me:before", "all:catch-all"]);
});

test("SMTP: with a rule that reads the headers, an address that does not exist is only settled after DATA", async (t) => {
	const { env, database, stored } = await fixture(t);
	database.db.exec(NEWSLETTER_RULE);
	const transport = await smtpClient(t, env);
	assert.deepEqual((await transport.sendMail({ from: "a@ext.test", to: "typo@one.test", subject: "newsletter", text: "body", headers: BULK })).accepted, ["typo@one.test"]);
	await assert.rejects(transport.sendMail({ from: "a@ext.test", to: "typo@one.test", subject: "personal", text: "body" }), (error) => {
		assert.equal(error.responseCode, 550);
		assert.equal(error.command, "DATA");
		return true;
	});
	assert.deepEqual(await stored(), ["all:newsletter"]);
});

test("SMTP: the DMARC report address is taken, whatever the rules say", async (t) => {
	const { env, database, queued } = await fixture(t);
	database.db.exec(`
		INSERT INTO domain_deliverability (domain_id, reports_enabled, updated_at) VALUES ('one', 1, 1);
		INSERT INTO routing_rules (id, user_id, domain_id, scope, pattern, match_field, match_operator, match_value, action, reject_reason, enabled, priority, created_at)
			VALUES ('none', 'admin', 'one', 'domain', '*', 'recipient', 'contains', '*', 'reject', 'No such user', 1, 10, 1);
	`);
	const transport = await smtpClient(t, env);
	await assert.rejects(transport.sendMail({ from: "a@ext.test", to: "typo@one.test", subject: "x", text: "body" }), /No such user/);
	assert.deepEqual((await transport.sendMail({ from: "a@ext.test", to: "mailflare-reports@one.test", subject: "report", text: "body" })).accepted, ["mailflare-reports@one.test"]);
	assert.equal(queued.length, 1);
});

test("SMTP: each recipient gets its own answer at RCPT TO, 550 for unmanaged and 451 for pending domains", async (t) => {
	const { env, database, queued, stored } = await fixture(t);
	await addDomainForUser(env, "admin", "skipped.test", { skipDns: true });
	database.db.prepare("INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('ext', 'admin', 'outside.test', ?, 'pending', 1)").run(EXTERNAL_ZONE_ID);
	const transport = await smtpClient(t, env);

	const info = await transport.sendMail({ from: "a@ext.test", to: ["me@one.test", "admin@skipped.test", "x@unmanaged.test", "me@outside.test"], subject: "smtp", text: "body" });
	assert.deepEqual(info.accepted, ["me@one.test"]);
	assert.deepEqual(Object.fromEntries(info.rejectedErrors.map((error) => [error.recipient, error.responseCode])), {
		"admin@skipped.test": 451,
		"x@unmanaged.test": 550,
		"me@outside.test": 550,
	});
	assert.deepEqual(queued.map((payload) => payload.to), ["me@one.test"]);
	assert.deepEqual(await stored(), ["me:smtp"]);
});

test("Worker: mail that will not be stored is refused or deferred on the live message, as on the other paths", async (t) => {
	const { env, database, objects, queued, deliverToWorker, stored } = await fixture(t);
	const { domain } = await addDomainForUser(env, "admin", "skipped.test", { skipDns: true });
	database.db.prepare("INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('skipped', 'admin', ?, 'admin', 1)").run(domain.id);
	database.db.prepare("INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('ext', 'admin', 'outside.test', ?, 'pending', 1)").run(EXTERNAL_ZONE_ID);

	assert.deepEqual(await deliverToWorker("x@unmanaged.test"), { result: "bounced", reason: "Relay access denied", forwarded: [] });
	assert.deepEqual(await deliverToWorker("me@outside.test"), { result: "bounced", reason: "Relay access denied", forwarded: [] });
	assert.deepEqual(await deliverToWorker("typo@one.test"), { result: "bounced", reason: "Mailbox unavailable", forwarded: [] });
	assert.equal((await deliverToWorker("admin@skipped.test")).result, "deferred");
	assert.equal(queued.length, 0);
	assert.deepEqual([...objects.keys()], [], "no raw copy is left behind");

	await getDb(env).update(domains).set(dnsSkippedUpdate(domain, false)).where(eq(domains.id, domain.id));
	assert.equal((await deliverToWorker("admin@skipped.test")).result, "accepted");
	assert.deepEqual(await stored(), ["skipped:hi"]);
});

test("Worker: delivery, catch-all, forward and reject rules, report mail and a failed check are unchanged", async (t) => {
	const { database, queued, deliverToWorker, stored } = await fixture(t);
	database.db.exec(NEWSLETTER_RULE);
	assert.equal((await deliverToWorker("me@one.test", "direct")).result, "accepted");
	assert.equal((await deliverToWorker("typo@one.test", "newsletter", BULK)).result, "accepted");
	database.db.exec(`
		INSERT INTO domain_deliverability (domain_id, reports_enabled, updated_at) VALUES ('one', 1, 1);
		INSERT INTO routing_rules (id, user_id, domain_id, scope, mailbox_id, pattern, match_field, match_operator, match_value, action, forward_to, reject_reason, enabled, priority, created_at) VALUES
			('blocked', 'admin', 'one', 'domain', NULL, 'blocked@one.test', 'recipient', 'exact', 'blocked@one.test', 'reject', NULL, 'No mail here', 1, 30, 1),
			('team', 'admin', 'one', 'domain', NULL, 'team@one.test', 'recipient', 'exact', 'team@one.test', 'forward', 'team@elsewhere.test', NULL, 1, 20, 1),
			('any', 'admin', 'one', 'domain', 'all', '*', 'recipient', 'contains', '*', 'store', NULL, NULL, 1, 5, 1);
	`);
	assert.equal((await deliverToWorker("anything@one.test", "catch-all")).result, "accepted");
	assert.deepEqual(await deliverToWorker("team@one.test", "forwarded"), { result: "accepted", forwarded: ["team@elsewhere.test"] });
	assert.deepEqual(await deliverToWorker("blocked@one.test", "blocked"), { result: "bounced", reason: "No mail here", forwarded: [] });
	assert.deepEqual(await stored(), ["all:catch-all", "me:direct", "all:newsletter"]);

	assert.equal((await deliverToWorker("mailflare-reports@one.test", "report")).result, "accepted");
	assert.equal(queued.length, 1);
	database.db.exec("ALTER TABLE domains DROP COLUMN send_as");
	assert.equal((await deliverToWorker("me@one.test", "migration-pending")).result, "accepted");
	assert.equal(queued.length, 2);
});

test("Worker: with the Email app off its own refusal still comes first", async (t) => {
	const { database, deliverToWorker } = await fixture(t);
	database.db.exec("INSERT INTO plugin_states (plugin_id, enabled, updated_at) VALUES ('app-email', 0, 1)");
	const outcome = await deliverToWorker("x@unmanaged.test");
	assert.equal(outcome.result, "bounced");
	assert.match(outcome.reason, /Email app is switched off/);
});
