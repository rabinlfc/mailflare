import { eq } from "drizzle-orm";
import { getDb } from "@/db";
import { domains } from "@/db/schema";
import { matchReportAddress } from "@/lib/deliverability/report-address";
import { EXTERNAL_ZONE_ID } from "@/lib/domains/external";
import { parseAddress } from "@/lib/utils";

/**
 * What can happen to mail for a domain, before any mailbox is looked up:
 * - `active`: routing decides.
 * - `report`: the DMARC report address, which is not a mailbox and which no routing rule applies to. Always taken.
 * - `pending`: a domain of this installation whose setup is not finished. Routing ignores it, so mail would be dropped;
 *   the sender should retry until it is.
 * - `unmanaged`: mail will never be kept here, so the sender should be told now.
 */
export type RecipientDomainState = "active" | "report" | "pending" | "unmanaged";

/** Told to the sender of mail for an unmanaged domain, on every path. */
export const UNMANAGED_DOMAIN_REASON = "Relay access denied";

/** Told to the sender when nothing on an active domain takes the address; the same words a disabled alias gets. */
export const UNKNOWN_ADDRESS_REASON = "Mailbox unavailable";

/** Thrown instead of taking mail for a pending domain. Callers answer with a temporary failure. */
export class RecipientDomainPendingError extends Error {
	constructor(address: string) {
		super(`Mail for ${address} is not taken yet: finish the setup of its domain first`);
		this.name = "RecipientDomainPendingError";
	}
}

export async function getRecipientDomainState(env: Pick<CloudflareEnv, "DB">, to: string): Promise<RecipientDomainState> {
	// Report mail is read whatever the status of its domain is, so it is not lost on a pending one.
	if (await matchReportAddress(env, to)) return "report";
	// Read as routing reads it, so an address routing would deliver is never refused here.
	const hostname = parseAddress(to)?.domain ?? to.slice(to.lastIndexOf("@") + 1).trim().toLowerCase();
	const [domain] = await getDb(env)
		.select({ status: domains.status, zoneId: domains.zoneId, sendAs: domains.sendAs })
		.from(domains)
		.where(eq(domains.hostname, hostname))
		.limit(1);
	if (!domain) return "unmanaged";
	if (domain.status === "active") return "active";
	// Both are stored as pending for good: the placeholder behind someone's outside account, and a domain only sent from.
	if (domain.zoneId === EXTERNAL_ZONE_ID || domain.sendAs) return "unmanaged";
	return "pending";
}
