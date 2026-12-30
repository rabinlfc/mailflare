import type { IncomingMailAdapter } from "@mailflare/plugin-sdk/mail";
import { getDb } from "@/db";
import { EMAIL_APP_OFF_REASON, isEmailAppOn } from "@/lib/apps/mail-app";
import { getService } from "@/lib/apps/registers";
import type { BatchBudget } from "@/lib/deliverability/ingest";
import type { InboundQueueMessage } from "@/lib/email/inbound";
import type { IncomingMailServiceV1, ProviderMailInput } from "@/lib/email/incoming-service-types";
import type { IntakeActions, IntakeInput, IntakeResult } from "@/lib/email/intake-types";
import { getRecipientDomainState, RecipientDomainPendingError, type RecipientDomainState, UNKNOWN_ADDRESS_REASON, UNMANAGED_DOMAIN_REASON } from "@/lib/email/recipient-domain";
import { resolveInboundAddress } from "@/lib/email/routing";

/*
 * Where mail enters core. Receiving itself belongs to the Email app. With the app off, or not in the build, mail is
 * refused where the sender can still be told and dropped where it cannot. An Email app that is on but offers no
 * receiving (a release older than this core) is a temporary failure: nothing is refused or deleted, so mail is retried.
 */
async function incoming(env: CloudflareEnv): Promise<IncomingMailServiceV1 | null> {
	const service = await getService<IncomingMailServiceV1>(env, "mail.incoming.v1");
	if (!service && (await isEmailAppOn(env))) throw new Error("The Email app in this build is too old to receive mail: update the app-email plugin and redeploy");
	return service;
}

type Envelope = Pick<IntakeInput, "from" | "to" | "headers">;

/** What will become of the mail, asked the way the queue consumer asks it: without a route it drops the mail. */
async function recipientState(env: CloudflareEnv, input: Envelope): Promise<RecipientDomainState | "unknown"> {
	const state = await getRecipientDomainState(env, input.to);
	if (state !== "active") return state;
	return (await resolveInboundAddress(getDb(env), input.to, input.from, { headers: input.headers })) ? "active" : "unknown";
}

/**
 * Why mail has to be refused for good, or null to take it. The Email app stores mail it finds no route for and the queue
 * drops it later, when the sender can no longer be told, so that is settled here: refused when the domain is not ours or
 * nothing on it takes the address, RecipientDomainPendingError (a temporary failure) while the domain's setup is not
 * finished.
 */
async function recipientRefusal(env: CloudflareEnv, input: Envelope): Promise<string | null> {
	// A failed check never stops mail from being stored (a migration may be pending); the queue retries it.
	const recipient = await recipientState(env, input).catch((error) => {
		console.error(`Recipient check failed for ${input.to}`, error);
		return "active" as const;
	});
	if (recipient === "pending") throw new RecipientDomainPendingError(input.to);
	if (recipient === "unmanaged") {
		console.warn(`Refused mail for a domain not managed here: ${input.to}`);
		return UNMANAGED_DOMAIN_REASON;
	}
	if (recipient === "unknown") {
		console.warn(`Refused mail for an address that does not exist: ${input.to}`);
		return UNKNOWN_ADDRESS_REASON;
	}
	return null;
}

/** Takes a live message from Cloudflare Email Routing. Throwing is a temporary failure, so the sender retries. */
export async function handleIncomingMail(env: CloudflareEnv, message: IncomingMailAdapter): Promise<void> {
	const service = await incoming(env);
	if (!service) return message.reject(EMAIL_APP_OFF_REASON);
	const refusal = await recipientRefusal(env, message);
	if (refusal) return message.reject(refusal);
	return service.handle(env, message);
}

/** Takes mail from the SMTP listener and the relay. */
export async function intakeIncomingMail(env: CloudflareEnv, input: IntakeInput, actions: IntakeActions): Promise<IntakeResult> {
	const reject = async (reason: string): Promise<IntakeResult> => {
		await actions.reject?.(reason);
		return { action: "reject", reason };
	};
	const service = await incoming(env);
	if (!service) return reject(EMAIL_APP_OFF_REASON);
	const refusal = await recipientRefusal(env, input);
	if (refusal) return reject(refusal);
	return service.intake(env, input, actions);
}

export async function intakeProviderMail(env: CloudflareEnv, input: ProviderMailInput): Promise<{ delivered: number; dropped: string | null }> {
	const service = await incoming(env);
	return service ? service.intakeProvider(env, input) : { delivered: 0, dropped: EMAIL_APP_OFF_REASON };
}

export async function processInboundMessage(env: CloudflareEnv, payload: InboundQueueMessage, options: { reportBudget?: BatchBudget } = {}): Promise<void> {
	const service = await incoming(env);
	if (service) return service.process(env, payload, options);
	// Queued before the Email app went away: dropped once, never retried.
	await env.BUCKET.delete(payload.rawR2Key).catch(() => undefined);
}
