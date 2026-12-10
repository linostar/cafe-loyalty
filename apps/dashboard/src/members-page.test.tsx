import { MEMBERS_PAGE_SIZE } from "@cafe-loyalty/shared";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LangProvider } from "./i18n.js";
import { MembersPage } from "./members-page.js";

function respond(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

// Fake members for the test only.
const shared = { cardId: "5e1c1a52-7c55-4a0e-9a5e-0d4c1b2a3f01", name: "Test Member", phone: "+96170000001", email: "member@example.com", contactShared: true, stamps: 3, joinedAt: "2026-10-01T09:00:00.000Z" };
const older = { cardId: "5e1c1a52-7c55-4a0e-9a5e-0d4c1b2a3f02", name: "Older Member", phone: null, email: null, contactShared: false, stamps: 1, joinedAt: "2026-09-01T09:00:00.000Z" };

/**
 * The fetch mock's answers: page `page` of 60 members, the two above on each, echoing the search. A search for "slow"
 * waits until `release` is called, so a test can act while it loads.
 */
function stubMembers() {
  let release: () => void = () => undefined;
  const slow = new Promise<void>((resolve) => {
    release = resolve;
  });
  const fetch = vi.fn(async (_path: string, init?: RequestInit) => {
    const body = JSON.parse(init?.body as string) as { query?: string; page: number };
    const query = body.query ?? "";
    if (query === "slow") {
      await slow;
    }
    return respond({ items: query === "nobody" ? [] : [shared, older], total: query === "nobody" ? 0 : 60, query, page: body.page, pageSize: MEMBERS_PAGE_SIZE });
  });
  vi.stubGlobal("fetch", fetch);
  return Object.assign(fetch, {
    release: () => {
      release();
    },
  });
}

const sent = (fetch: ReturnType<typeof stubMembers>, call: number) => {
  const [path, init] = fetch.mock.calls[call] ?? [];
  return { path, method: init?.method, body: JSON.parse(init?.body as string) as unknown };
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("MembersPage", () => {
  it("labels every cell with its column, in the page's language, for the card layout below the wide one", async () => {
    stubMembers();
    vi.spyOn(navigator, "languages", "get").mockReturnValue(["ar"]);
    render(
      <LangProvider>
        <MembersPage endpoint="/api/members" />
      </LangProvider>,
    );
    const row = (await screen.findByText("Test Member")).closest("tr");
    expect([...(row?.children ?? [])].map((cell) => cell.getAttribute("data-label"))).toEqual(["الاسم", "رقم الجوال", "البريد الإلكتروني", "الأختام", "تاريخ الانضمام"]);
    expect(screen.getByRole("table")).toHaveClass("members-table");
  });

  it("shows the number and email only of members who share them, and pages with Previous and Next", async () => {
    const fetch = stubMembers();
    render(<MembersPage endpoint="/api/members" />);
    const row = (await screen.findByText("Test Member")).closest("tr");
    expect(row).not.toBeNull();
    expect(within(row ?? document.body).getByText("+96170000001")).toBeInTheDocument();
    expect(within(row ?? document.body).getByText("member@example.com")).toBeInTheDocument();
    const hidden = screen.getByText("Older Member").closest("tr") ?? document.body;
    expect(within(hidden).getAllByText("Not shared")).toHaveLength(2);
    expect(screen.getByText("60 customers.")).toBeInTheDocument();
    // POST, so nothing searched is in an address.
    expect(sent(fetch, 0)).toEqual({ path: "/api/members", method: "POST", body: { query: "", page: 1 } });

    const previous = screen.getByRole("button", { name: "Previous" });
    expect(previous).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(previous);
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    await screen.findByText("Page 2 of 3");
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(sent(fetch, 1).body).toEqual({ query: "", page: 2 });
  });

  it("says in the number's place that a card waits for a number another card uses, and only for that card", async () => {
    const waiting = { ...shared, cardId: "5e1c1a52-7c55-4a0e-9a5e-0d4c1b2a3f09", name: "Waiting Member", phone: null, email: null, phoneWaiting: true };
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(respond({ items: [shared, waiting], total: 2, query: "", page: 1, pageSize: MEMBERS_PAGE_SIZE }))),
    );
    render(<MembersPage endpoint="/api/members" />);
    const waitingRow = (await screen.findByText("Waiting Member")).closest("tr") ?? document.body;
    expect(within(waitingRow).getByText("Number not linked: another card here uses it.")).toBeInTheDocument();
    const normalRow = screen.getByText("Test Member").closest("tr") ?? document.body;
    expect(within(normalRow).queryByText("Number not linked: another card here uses it.")).not.toBeInTheDocument();
    expect(within(normalRow).getByText("+96170000001")).toBeInTheDocument();
  });

  it("marks a disputed number, and the owner's page confirms it after asking, at the card's own address", async () => {
    // The mark is on the member until the clear was answered, as on the server.
    let cleared = false;
    const fetch = vi.fn((path: string, init?: RequestInit) => {
      if (path.endsWith("/clear")) {
        cleared = true;
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      const disputed = { ...shared, phoneDisputedAt: cleared ? null : "2026-11-20T09:00:00.000Z" };
      return Promise.resolve(respond({ items: [disputed, older], total: 2, query: "", page: (JSON.parse(init?.body as string) as { page: number }).page, pageSize: MEMBERS_PAGE_SIZE }));
    });
    vi.stubGlobal("fetch", fetch);
    render(<MembersPage endpoint="/api/members" clearDisputePath={(cardId) => `/api/members/${cardId}/phone-dispute/clear`} />);
    const row = (await screen.findByText("Test Member")).closest("tr") ?? document.body;
    expect(within(row).getByText(/^Number disputed since /)).toBeInTheDocument();
    // What confirming means is read with the button, and nothing is sent before the second step.
    const ask = within(row).getByRole("button", { name: "Confirm the number of Test Member" });
    expect(ask).toHaveAccessibleDescription(/Confirm a number only when you know that the card's holder owns it: the dispute is then cleared\. The counter takes the number again once that card has been scanned by its QR code at least once\./);
    expect(document.body).not.toHaveTextContent(/work again/);
    expect(screen.getAllByRole("button", { name: /^Confirm the number/ })).toHaveLength(1);
    fireEvent.click(ask);
    expect(fetch).toHaveBeenCalledTimes(1);
    fireEvent.click(within(row).getByRole("button", { name: "Yes, it is their number: Test Member" }));
    // It says what is true for every card: a card never scanned still needs its QR once (PHONE_NOT_CONFIRMED).
    expect(await screen.findByText("The number is confirmed and its dispute is cleared. If this card was never scanned at the counter, scan its QR code once: after that, stamps by number work.")).toBeInTheDocument();
    const [path, init] = fetch.mock.calls[1] ?? [];
    // It names the dispute that was confirmed, as the list gave it.
    expect({ path, method: init?.method, body: init?.body }).toEqual({ path: `/api/members/${shared.cardId}/phone-dispute/clear`, method: "POST", body: JSON.stringify({ phoneDisputedAt: "2026-11-20T09:00:00.000Z" }) });
    // The mark and its button go at once; the members are then loaded again, and still show none.
    expect(screen.queryByText(/^Number disputed since /)).toBeNull();
    expect(screen.queryByRole("button", { name: /^Confirm the number/ })).toBeNull();
    await waitFor(() => {
      expect(fetch).toHaveBeenCalledTimes(3);
    });
    expect(sent(fetch as unknown as ReturnType<typeof stubMembers>, 2)).toEqual({ path: "/api/members", method: "POST", body: { query: "", page: 1 } });
    expect(screen.queryByText(/^Number disputed since /)).toBeNull();
    expect(screen.getByRole("heading", { name: "Customers" })).toHaveFocus();
  });

  it("names each member's button apart, and drops the notice with the next search", async () => {
    const nameless = (cardId: string, joinedAt: string) => ({ ...older, cardId, name: null, joinedAt, phoneDisputedAt: "2026-11-20T09:00:00.000Z" });
    const items = [nameless("5e1c1a52-7c55-4a0e-9a5e-0d4c1b2a3f11", "2026-09-01T09:00:00.000Z"), nameless("5e1c1a52-7c55-4a0e-9a5e-0d4c1b2a3f12", "2026-09-02T10:30:00.000Z")];
    const fetch = vi.fn((path: string, init?: RequestInit) => {
      const body = JSON.parse(init?.body as string) as { query?: string; page?: number };
      return Promise.resolve(path.endsWith("/clear") ? new Response(null, { status: 204 }) : respond({ items, total: 2, query: body.query ?? "", page: body.page, pageSize: MEMBERS_PAGE_SIZE }));
    });
    vi.stubGlobal("fetch", fetch);
    render(<MembersPage endpoint="/api/members" clearDisputePath={(cardId) => `/api/members/${cardId}/phone-dispute/clear`} />);
    const asks = await screen.findAllByRole("button", { name: /^Confirm the number of the customer who joined on / });
    expect(new Set(asks.map((button) => button.getAttribute("aria-label"))).size).toBe(2);
    fireEvent.click(asks[0] ?? document.body);
    fireEvent.click(screen.getByRole("button", { name: /^Yes, it is their number: the customer who joined on / }));
    const notice = "The number is confirmed and its dispute is cleared. If this card was never scanned at the counter, scan its QR code once: after that, stamps by number work.";
    expect(await screen.findByText(notice)).toBeInTheDocument();
    fireEvent.change(screen.getByRole("textbox", { name: "Search customers" }), { target: { value: "other" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    expect(screen.queryByText(notice)).toBeNull();
  });

  it("keeps a newer dispute that a search showed while the confirmation of the older one was on its way", async () => {
    let answerClear: (response: Response) => void = () => undefined;
    let answerReload: () => void = () => undefined;
    let lists = 0;
    const disputedAt = (at: string) => ({ items: [{ ...shared, phoneDisputedAt: at }], total: 1, pageSize: MEMBERS_PAGE_SIZE });
    const fetch = vi.fn((path: string, init?: RequestInit) => {
      if (path.endsWith("/clear")) {
        return new Promise<Response>((resolve) => {
          answerClear = resolve;
        });
      }
      const body = JSON.parse(init?.body as string) as { query?: string; page: number };
      // Someone signed up with the number again after the clear reached the server: every later answer has the new mark.
      const response = respond({ ...disputedAt(body.query === "again" ? "2026-11-25T09:00:00.000Z" : "2026-11-20T09:00:00.000Z"), query: body.query ?? "", page: body.page });
      lists += 1;
      if (lists < 3) {
        return Promise.resolve(response);
      }
      // The third list is the reload after the clear: held, so what the page shows before it answers is the page's own doing.
      return new Promise<Response>((resolve) => {
        answerReload = () => {
          resolve(response);
        };
      });
    });
    vi.stubGlobal("fetch", fetch);
    render(<MembersPage endpoint="/api/members" clearDisputePath={(cardId) => `/api/members/${cardId}/phone-dispute/clear`} />);
    fireEvent.click(await screen.findByRole("button", { name: "Confirm the number of Test Member" }));
    fireEvent.click(screen.getByRole("button", { name: "Yes, it is their number: Test Member" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Search customers" }), { target: { value: "again" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    expect(await screen.findByText(/^Number disputed since .*25/)).toBeInTheDocument();
    answerClear(new Response(null, { status: 204 }));
    // The reload is asked for in the render that follows the clear's answer, so the page has applied that answer by now;
    // the reload itself has not answered. The newer mark is still there: the clear was for the older one.
    await waitFor(() => {
      expect(lists).toBe(3);
    });
    expect(screen.getByText(/^Number disputed since .*25/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Confirm the number of Test Member" })).toBeInTheDocument();
    // And after the reload answers.
    answerReload();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.getByText(/^Number disputed since .*25/)).toBeInTheDocument();
  });

  it("drops a search that read the mark before it was cleared and answers after, and asks again", async () => {
    let cleared = false;
    let answerStale: () => void = () => undefined;
    const answer = (query: string, at: string | null) => respond({ items: [{ ...shared, phoneDisputedAt: at }], total: 1, query, page: 1, pageSize: MEMBERS_PAGE_SIZE });
    const fetch = vi.fn((path: string, init?: RequestInit) => {
      if (path.endsWith("/clear")) {
        cleared = true;
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      const query = (JSON.parse(init?.body as string) as { query?: string }).query ?? "";
      if (query === "stale" && !cleared) {
        // Read on the server before the clear, answered after it.
        return new Promise<Response>((resolve) => {
          answerStale = () => {
            resolve(answer(query, "2026-11-20T09:00:00.000Z"));
          };
        });
      }
      return Promise.resolve(answer(query, cleared ? null : "2026-11-20T09:00:00.000Z"));
    });
    vi.stubGlobal("fetch", fetch);
    render(<MembersPage endpoint="/api/members" clearDisputePath={(cardId) => `/api/members/${cardId}/phone-dispute/clear`} />);
    const ask = await screen.findByRole("button", { name: "Confirm the number of Test Member" });
    fireEvent.change(screen.getByRole("textbox", { name: "Search customers" }), { target: { value: "stale" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    fireEvent.click(ask);
    fireEvent.click(screen.getByRole("button", { name: "Yes, it is their number: Test Member" }));
    // The search is asked again after the clear (its first request no longer counts), and answers without the mark.
    await waitFor(() => {
      expect(fetch.mock.calls.filter(([path, init]) => !path.endsWith("/clear") && (init?.body as string).includes("stale"))).toHaveLength(2);
    });
    await waitFor(() => {
      expect(screen.queryByText(/^Number disputed since /)).toBeNull();
    });
    answerStale();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByText(/^Number disputed since /)).toBeNull();
    expect(screen.getByText("Test Member")).toBeInTheDocument();
  });

  it("says when the number was disputed again since the list was loaded, and loads the list again to show it", async () => {
    // Another tab cleared the dispute this page shows, and someone signed up with the number again: the server has a newer one.
    let asked = false;
    const named: unknown[] = [];
    const fetch = vi.fn((path: string, init?: RequestInit) => {
      if (path.endsWith("/clear")) {
        asked = true;
        named.push(JSON.parse(init?.body as string));
        return Promise.resolve(new Response(JSON.stringify({ code: "CONFLICT", message: "This number was disputed again after this page was loaded. Check the list, then confirm the number again if it is still this customer's.", retryable: false }), { status: 409, headers: { "content-type": "application/json" } }));
      }
      return Promise.resolve(respond({ items: [{ ...shared, phoneDisputedAt: asked ? "2026-11-25T09:00:00.000Z" : "2026-11-20T09:00:00.000Z" }], total: 1, query: "", page: 1, pageSize: MEMBERS_PAGE_SIZE }));
    });
    vi.stubGlobal("fetch", fetch);
    render(<MembersPage endpoint="/api/members" clearDisputePath={(cardId) => `/api/members/${cardId}/phone-dispute/clear`} />);
    fireEvent.click(await screen.findByRole("button", { name: "Confirm the number of Test Member" }));
    fireEvent.click(screen.getByRole("button", { name: "Yes, it is their number: Test Member" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("This number was disputed again after this page was loaded. Check the list, then confirm the number again if it is still this customer's.");
    // The newer dispute is shown, with its button, and nothing says the number is confirmed.
    expect(await screen.findByText(/^Number disputed since .*25/)).toBeInTheDocument();
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(screen.getByRole("button", { name: "Confirm the number of Test Member" })).toBeInTheDocument();
    expect(screen.queryByText(/The number is confirmed/)).toBeNull();
    // Confirmed again, it names the newer dispute.
    fireEvent.click(screen.getByRole("button", { name: "Confirm the number of Test Member" }));
    fireEvent.click(screen.getByRole("button", { name: "Yes, it is their number: Test Member" }));
    await waitFor(() => {
      expect(named).toEqual([{ phoneDisputedAt: "2026-11-20T09:00:00.000Z" }, { phoneDisputedAt: "2026-11-25T09:00:00.000Z" }]);
    });
  });

  it("deletes a member after asking again, saying what is lost, and takes them off the list and the count", async () => {
    // The server's list: the deleted member is no longer in it.
    let members = [shared, { ...older, name: null }];
    const fetch = vi.fn((path: string, init?: RequestInit) => {
      if (init?.method === "DELETE") {
        members = members.filter((member) => !path.endsWith(member.cardId));
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      return Promise.resolve(respond({ items: members, total: members.length, query: "", page: 1, pageSize: MEMBERS_PAGE_SIZE }));
    });
    vi.stubGlobal("fetch", fetch);
    render(<MembersPage endpoint="/api/members" deletePath={(cardId) => `/api/members/${cardId}`} />);
    const row = (await screen.findByText("Test Member")).closest("tr") ?? document.body;
    expect(screen.getByText("2 customers.")).toBeInTheDocument();
    // Every member has its own button, named apart: by name, or by when they joined.
    const asks = screen.getAllByRole("button", { name: /^Delete customer: / });
    expect(asks.map((button) => button.getAttribute("aria-label"))).toEqual(["Delete customer: Test Member", expect.stringMatching(/^Delete customer: joined on /) as string]);
    expect(asks.every((button) => button.textContent === "Delete customer")).toBe(true);
    const ask = within(row).getByRole("button", { name: "Delete customer: Test Member" });
    expect(ask).toHaveAccessibleDescription("Deleting a customer cannot be undone: their card, their stamps and any reward due are lost. Their wallet pass stays on their phone but no longer updates, and a visit scanned with it is refused.");
    fireEvent.click(ask);
    // Nothing is sent before the second step, which can be cancelled.
    expect(fetch).toHaveBeenCalledTimes(1);
    fireEvent.click(within(row).getByRole("button", { name: "Cancel" }));
    expect(fetch).toHaveBeenCalledTimes(1);
    fireEvent.click(within(row).getByRole("button", { name: "Delete customer: Test Member" }));
    const confirm = within(row).getByRole("button", { name: "Yes, delete for good: Test Member" });
    expect(confirm).toHaveClass("danger");
    fireEvent.click(confirm);
    expect(await screen.findByText("The customer is deleted.")).toBeInTheDocument();
    const [path, init] = fetch.mock.calls[1] ?? [];
    expect({ path, method: init?.method, body: init?.body }).toEqual({ path: `/api/members/${shared.cardId}`, method: "DELETE", body: "{}" });
    // The member is off the list and the count; the list is then loaded again; focus is on the page's heading.
    expect(screen.queryByText("Test Member")).toBeNull();
    expect(screen.getByText("1 customer.")).toBeInTheDocument();
    await waitFor(() => {
      expect(fetch).toHaveBeenCalledTimes(3);
    });
    expect(screen.getByRole("heading", { name: "Customers" })).toHaveFocus();
    expect(screen.getByText("The customer is deleted.")).toHaveAttribute("role", "status");
  });

  it("says when the member was already deleted elsewhere, and loads the list again without them", async () => {
    let gone = false;
    const fetch = vi.fn((path: string, init?: RequestInit) => {
      if (init?.method === "DELETE" && path.includes("/members/")) {
        gone = true;
        const body = { code: "NOT_FOUND", message: "This customer's card does not exist. Reload the page to see the current list.", retryable: false };
        return Promise.resolve(new Response(JSON.stringify(body), { status: 404, headers: { "content-type": "application/json" } }));
      }
      return Promise.resolve(respond({ items: gone ? [older] : [shared, older], total: gone ? 1 : 2, query: "", page: 1, pageSize: MEMBERS_PAGE_SIZE }));
    });
    vi.stubGlobal("fetch", fetch);
    // The operator's page, at the café's own address.
    const cafe = "0b9a3c4d-1e2f-4a5b-8c7d-6e5f4a3b2c1d";
    render(<MembersPage endpoint={`/api/admin/cafes/${cafe}/members`} cafeName="Fake Café" deletePath={(cardId) => `/api/admin/cafes/${cafe}/members/${cardId}`} />);
    fireEvent.click(await screen.findByRole("button", { name: "Delete customer: Test Member" }));
    fireEvent.click(screen.getByRole("button", { name: "Yes, delete for good: Test Member" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("This customer's card does not exist. Reload the page to see the current list.");
    await waitFor(() => {
      expect(screen.queryByText("Test Member")).toBeNull();
    });
    expect(fetch.mock.calls[1]?.[0]).toBe(`/api/admin/cafes/${cafe}/members/${shared.cardId}`);
    expect(screen.queryByText("The customer is deleted.")).toBeNull();
    // The operator deletes, but never confirms a number.
    expect(screen.getByRole("button", { name: "Delete customer: Older Member" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Confirm the number/ })).toBeNull();
  });

  it("has no Delete button and no Actions column on a page that is given no address to delete at", async () => {
    stubMembers();
    render(<MembersPage endpoint="/api/members" />);
    await screen.findByText("Test Member");
    expect(screen.queryByRole("button", { name: /^Delete customer/ })).toBeNull();
    expect(screen.queryByRole("columnheader", { name: "Actions" })).toBeNull();
  });

  it("shows the operator a disputed number with no way to confirm it", async () => {
    const fetch = vi.fn(() => Promise.resolve(respond({ items: [{ ...shared, phoneDisputedAt: "2026-11-20T09:00:00.000Z" }], total: 1, query: "", page: 1, pageSize: MEMBERS_PAGE_SIZE })));
    vi.stubGlobal("fetch", fetch);
    render(<MembersPage endpoint="/api/admin/cafes/0b9a3c4d-1e2f-4a5b-8c7d-6e5f4a3b2c1d/members" cafeName="Fake Café" />);
    expect(await screen.findByText(/^Number disputed since /)).toBeInTheDocument();
    expect(screen.getByText(/^A number is disputed when someone else signed up here/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Confirm the number/ })).toBeNull();
  });

  it("searches from the first page, says when nothing matches, and Show all clears the search and focuses the box", async () => {
    const fetch = stubMembers();
    render(<MembersPage endpoint="/api/admin/cafes/0b9a3c4d-1e2f-4a5b-8c7d-6e5f4a3b2c1d/members" cafeName="Fake Café" />);
    expect(await screen.findByRole("heading", { name: "Customers of Fake Café" })).toBeInTheDocument();
    const box = screen.getByRole("textbox", { name: "Search customers" });
    fireEvent.change(box, { target: { value: "  nobody " } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    expect(await screen.findByText("No customers match this search.")).toBeInTheDocument();
    expect(sent(fetch, 1)).toEqual({ path: "/api/admin/cafes/0b9a3c4d-1e2f-4a5b-8c7d-6e5f4a3b2c1d/members", method: "POST", body: { query: "nobody", page: 1 } });

    fireEvent.click(screen.getByRole("button", { name: "Show all" }));
    await screen.findByText("Test Member");
    expect(box).toHaveValue("");
    expect(box).toHaveFocus();
    expect(screen.queryByRole("button", { name: "Show all" })).toBeNull();
    await waitFor(() => {
      expect(sent(fetch, 2).body).toEqual({ query: "", page: 1 });
    });
  });

  it("pages nowhere while a new search loads, so the new search never takes the previous one's page", async () => {
    const fetch = stubMembers();
    render(<MembersPage endpoint="/api/members" />);
    fireEvent.click(await screen.findByRole("button", { name: "Next" }));
    await screen.findByText("Page 2 of 3");

    fireEvent.change(screen.getByRole("textbox", { name: "Search customers" }), { target: { value: "slow" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() => {
      expect(fetch).toHaveBeenCalledTimes(3);
    });
    // Page 2 of the last search is still shown, but it no longer answers what was asked.
    const next = screen.getByRole("button", { name: "Next" });
    expect(next).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(next);
    fireEvent.click(screen.getByRole("button", { name: "Previous" }));
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(sent(fetch, 2).body).toEqual({ query: "slow", page: 1 });

    fetch.release();
    await screen.findByText("Page 1 of 3");
    expect(screen.getByRole("button", { name: "Next" })).not.toHaveAttribute("aria-disabled");
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("goes to the last page when the one asked for is past the end, as members were deleted meanwhile", async () => {
    // 26 members when page 1 loads; one is deleted before page 2 answers, which leaves page 2 empty.
    const fetch = vi.fn((_path: string, init?: RequestInit) => {
      const { page } = JSON.parse(init?.body as string) as { page: number };
      const total = fetch.mock.calls.length === 1 ? MEMBERS_PAGE_SIZE + 1 : MEMBERS_PAGE_SIZE;
      return Promise.resolve(respond({ items: page === 1 ? [shared, older] : [], total, query: "", page, pageSize: MEMBERS_PAGE_SIZE }));
    });
    vi.stubGlobal("fetch", fetch);
    render(<MembersPage endpoint="/api/members" />);
    fireEvent.click(await screen.findByRole("button", { name: "Next" }));
    await waitFor(() => {
      expect(fetch).toHaveBeenCalledTimes(3);
    });
    expect(await screen.findByText("Test Member")).toBeInTheDocument();
    expect(screen.queryByText(/No members yet/)).toBeNull();
    expect(fetch.mock.calls.map(([, init]) => JSON.parse(init?.body as string) as unknown)).toEqual([
      { query: "", page: 1 },
      { query: "", page: 2 },
      { query: "", page: 1 },
    ]);
  });
});
