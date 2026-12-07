import { z } from "zod";
import { apiText } from "./api-messages.js";

/** The Members page shows this many cards a page, newest first. */
export const MEMBERS_PAGE_SIZE = 25;

/**
 * A Members page request (owner `POST /api/members`, operator `POST /api/admin/cafes/:id/members`). A POST, so a
 * searched name, number or email travels in the body and never in an address that access logs record.
 */
export const membersRequestSchema = z.object({
  /** Part of a name or email, or a full phone number; empty or left out lists every member. */
  query: z.string().trim().max(254, apiText("Search with at most 254 characters.")).optional(),
  page: z.int(apiText("Use a page number from the list.")).min(1, apiText("Use a page number from the list.")).max(100_000, apiText("Use a page number from the list.")),
});

/**
 * A card at the café. `contactShared` is false for a card whose holder accepted the first privacy notice, which said the
 * café does not see their number: `phone` and `email` are then null whatever is stored.
 */
export const memberSchema = z.object({
  cardId: z.uuid(),
  name: z.string().nullable(),
  phone: z.string().nullable(),
  email: z.string().nullable(),
  contactShared: z.boolean(),
  stamps: z.int().min(0),
  joinedAt: z.iso.datetime({ offset: false }),
});

/**
 * A page of members, newest first, with how many match in all, and the search it answers (as trimmed, "" for none): the
 * page pages on only while what it shows answers what it last asked.
 */
export const membersPageSchema = z.object({ items: z.array(memberSchema), total: z.int().min(0), query: z.string(), page: z.int().min(1), pageSize: z.int().min(1) });

export type MembersRequest = z.output<typeof membersRequestSchema>;
export type Member = z.output<typeof memberSchema>;
export type MembersPage = z.output<typeof membersPageSchema>;
