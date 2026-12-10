import { DEFAULT_CARD_COLORS, DEFAULT_STAMP_SHAPE, MEMBERS_PAGE_SIZE } from "@cafe-loyalty/shared";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AdminArea } from "./admin-page.js";

function respond(status: number, body?: unknown): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

// Fake data for the test only.
const CAFE = "0b9a3c4d-1e2f-4a5b-8c7d-6e5f4a3b2c1d";
const OTHER_CAFE = "0b9a3c4d-1e2f-4a5b-8c7d-6e5f4a3b2c1e";
const CARD = "5e1c1a52-7c55-4a0e-9a5e-0d4c1b2a3f01";
const cafe = (id: string, name: string) => ({
  id,
  name,
  plan: "pilot",
  createdAt: "2026-10-01T09:00:00.000Z",
  cardColors: { ...DEFAULT_CARD_COLORS },
  logoHash: null,
  stampMaskHash: null,
  pictureMaskHash: null,
  stampShape: DEFAULT_STAMP_SHAPE,
  paidCents: 0,
  payments: [],
  owners: [],
  openInvites: [],
});
const member = { cardId: CARD, name: "Test Member", phone: "+96170000001", email: null, contactShared: true, stamps: 3, phoneDisputedAt: null, joinedAt: "2026-10-01T09:00:00.000Z" };

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the operator's members page of a café", () => {
  it("deletes a member at that café's own address, never another café's", async () => {
    let members = [member];
    const fetch = vi.fn((path: string, init?: RequestInit) => {
      if (path === "/api/admin/session") {
        return Promise.resolve(respond(200, { operator: { id: "6f1c1a52-7c55-4a0e-9a5e-0d4c1b2a3f40", email: "operator@example.com" } }));
      }
      if (path === "/api/admin/cafes") {
        return Promise.resolve(respond(200, { cafes: [cafe(OTHER_CAFE, "Other Fake Café"), cafe(CAFE, "Fake Café")] }));
      }
      if (init?.method === "DELETE") {
        members = [];
        return Promise.resolve(respond(204));
      }
      return Promise.resolve(respond(200, { items: members, total: members.length, query: "", page: 1, pageSize: MEMBERS_PAGE_SIZE }));
    });
    vi.stubGlobal("fetch", fetch);
    render(<AdminArea path={`/admin/cafes/${CAFE}/members`} layout={(children) => <main>{children}</main>} />);
    expect(await screen.findByRole("heading", { name: "Customers of Fake Café" })).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: "Delete customer: Test Member" }));
    fireEvent.click(screen.getByRole("button", { name: "Yes, delete for good: Test Member" }));
    expect(await screen.findByText("The customer is deleted.")).toBeInTheDocument();
    const deletes = fetch.mock.calls.filter(([, init]) => init?.method === "DELETE").map(([path]) => path);
    expect(deletes).toEqual([`/api/admin/cafes/${CAFE}/members/${CARD}`]);
    // The list it loads, before and after, is that café's too.
    await waitFor(() => {
      expect(fetch.mock.calls.filter(([path]) => path === `/api/admin/cafes/${CAFE}/members`)).toHaveLength(2);
    });
    expect(screen.queryByText("Test Member")).toBeNull();
    // The operator never confirms a number: that is the owner's to do.
    expect(screen.queryByRole("button", { name: /^Confirm the number/ })).toBeNull();
  });
});
