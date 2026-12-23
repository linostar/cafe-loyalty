import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { dateFormat } from "./i18n.js";
import { NotificationsPage } from "./notifications-page.js";

function respond(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

// Fake messages for the test only.
const SENT = { id: "8b2d2b63-8d66-4b1f-8b6f-1e5d2c3b4a51", text: "Closed on Friday", state: "sent", sendDay: "2026-12-09", sentAt: "2026-12-09T08:00:00.000Z", recipients: 12, notified: 9 };
const PAGE = { items: [SENT], total: 1, page: 1, pageSize: 20, audience: 14, timeZone: "Asia/Beirut", blocked: "none", nextSendAt: null };
// December 10 has its two messages: the next send day opens at the café's midnight, 00:00 on December 11 in Beirut (UTC+2).
const TAKEN = { ...PAGE, blocked: "sent_for_day", nextSendAt: "2026-12-10T22:00:00.000Z" };
// The answer to an accepted send, as the server builds it in the send's own transaction: the new message first, waiting
// (no worker has sent it yet), so the page keeps its "being sent" notice until a reload shows it sent.
const SENT_NOW = { ...TAKEN, total: 2, items: [{ ...SENT, id: "9c3e3c74-9e77-4c2a-9c7a-2f6e3d4c5b64", text: "Hello", state: "waiting", sendDay: "2026-12-10", sentAt: null, recipients: null, notified: null }, SENT] };
// The same for a past message sent again: a new waiting copy of its text.
const RESENT_NOW = { ...TAKEN, total: 2, items: [{ ...SENT, id: "7a1d1a52-7c55-4a0e-9a5e-0d4c1b2a3f88", state: "waiting", sendDay: "2026-12-10", sentAt: null, recipients: null, notified: null }, SENT] };

// The day's first message, not sent yet: the next one waits for it, not for a time.
const FIRST_NOW = { ...SENT_NOW, nextSendAt: null };

/** Answers each request with `answer(path, method)`: a POST with status 201, as the API does. */
function stubApi(answer: (path: string, method: string) => unknown) {
  const fetch = vi.fn((path: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    return Promise.resolve(respond(answer(path, method), method === "POST" ? 201 : 200));
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

const sent = (fetch: ReturnType<typeof stubApi>, call: number) => {
  const [path, init] = fetch.mock.calls[call] ?? [];
  return { path, method: init?.method, body: init?.body };
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Whether leaving the page now would ask first. */
function leavingAsks(): boolean {
  const event = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

describe("NotificationsPage", () => {
  it("counts the characters, asks before sending with the number of cards, and sends the trimmed text", async () => {
    const fetch = stubApi((_path, method) => (method === "POST" ? { ...TAKEN, items: [{ ...SENT, id: "9c3e3c74-9e77-4c2a-9c7a-2f6e3d4c5b64", text: "Hello", state: "waiting", sentAt: null, recipients: null, notified: null }, SENT] } : PAGE));
    render(<NotificationsPage />);
    const box = await screen.findByRole("textbox", { name: "Message" });
    // Messages go out at once, at any hour: the explanation names no delivery hours.
    expect(screen.getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "The message goes to customers who accepted offers and have your card in Apple Wallet or Google Wallet.",
      "A customer who already got 2 notifications today sees the message on the card, but gets no lock-screen notification.",
      "You can send up to 2 messages a day. The card shows the newest one.",
    ]);
    // Twice the limit: maxlength counts UTF-16 units, an emoji two; the schema keeps the limit of 150.
    expect(box).toHaveAttribute("maxlength", "300");
    fireEvent.change(box, { target: { value: "  Hello  " } });
    expect(screen.getByText("5 of 150 characters")).toBeInTheDocument();
    // The hint and the counter are read with the box.
    expect(box).toHaveAccessibleDescription("Plain text, 1 to 150 characters. Customers see it as you write it. 5 of 150 characters");

    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    // Nothing is sent before the second step.
    expect(fetch).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Yes, send to 14 cards" }));
    expect(await screen.findByText("The message is being sent to your customers.")).toBeInTheDocument();
    expect(sent(fetch, 1)).toEqual({ path: "/api/notifications", method: "POST", body: JSON.stringify({ text: "Hello" }) });
    // The answer is shown: no box, no Send again, the new message at the top of the list.
    expect(screen.queryByRole("textbox", { name: "Message" })).toBeNull();
    expect(screen.getByRole("cell", { name: "Hello" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Push notifications" })).toHaveFocus();
  });

  it("counts an emoji as one character, as the server does, and sends 150 of them", async () => {
    const fetch = stubApi((_path, method) => (method === "POST" ? SENT_NOW : PAGE));
    render(<NotificationsPage />);
    const box = await screen.findByRole("textbox", { name: "Message" });
    const text = "😀".repeat(150);
    fireEvent.change(box, { target: { value: text } });
    expect(screen.getByText("150 of 150 characters")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    fireEvent.click(screen.getByRole("button", { name: "Yes, send to 14 cards" }));
    expect(await screen.findByText("The message is being sent to your customers.")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(sent(fetch, 1)).toEqual({ path: "/api/notifications", method: "POST", body: JSON.stringify({ text }) });
  });

  it("counts the text the schema checks: a letter and its accent are one character, an invisible character none", async () => {
    stubApi(() => PAGE);
    render(<NotificationsPage />);
    const box = await screen.findByRole("textbox", { name: "Message" });
    // 150 letters with a combining accent are 300 code points as typed and 150 once normalized, which the schema accepts.
    fireEvent.change(box, { target: { value: "e\u0301".repeat(150) } });
    expect(screen.getByText("150 of 150 characters")).toBeInTheDocument();
    // A zero-width space is dropped before the count.
    fireEvent.change(box, { target: { value: "a\u200Bb" } });
    expect(screen.getByText("2 of 150 characters")).toBeInTheDocument();
  });

  it("does not send an empty message and says why at the box", async () => {
    const fetch = stubApi(() => PAGE);
    render(<NotificationsPage />);
    const box = await screen.findByRole("textbox", { name: "Message" });
    fireEvent.change(box, { target: { value: "   " } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    fireEvent.click(screen.getByRole("button", { name: "Yes, send to 14 cards" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Write the message.");
    expect(box).toHaveAttribute("aria-invalid", "true");
    expect(box).toHaveAccessibleDescription(/Write the message\.$/);
    await waitFor(() => {
      expect(box).toHaveFocus();
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    // Typing again takes the message away.
    fireEvent.change(box, { target: { value: "Hello" } });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(box).not.toHaveAttribute("aria-invalid");
  });

  it("asks before leaving with a message typed and not sent, and stops asking once it is sent", async () => {
    stubApi((_path, method) => (method === "POST" ? SENT_NOW : PAGE));
    render(<NotificationsPage />);
    const box = await screen.findByRole("textbox", { name: "Message" });
    expect(leavingAsks()).toBe(false);
    fireEvent.input(box, { target: { value: "Hello" } });
    expect(leavingAsks()).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    fireEvent.click(screen.getByRole("button", { name: "Yes, send to 14 cards" }));
    expect(await screen.findByText("The message is being sent to your customers.")).toBeInTheDocument();
    expect(leavingAsks()).toBe(false);
  });

  it("locks the box while a send is on its way", async () => {
    let answerPost: (response: Response) => void = () => undefined;
    const fetch = vi.fn((_path: string, init?: RequestInit) =>
      init?.method === "POST"
        ? new Promise<Response>((resolve) => {
            answerPost = resolve;
          })
        : Promise.resolve(respond(PAGE)),
    );
    vi.stubGlobal("fetch", fetch);
    render(<NotificationsPage />);
    const box = await screen.findByRole("textbox", { name: "Message" });
    expect(box).not.toHaveAttribute("readonly");
    fireEvent.change(box, { target: { value: "Hello" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    fireEvent.click(screen.getByRole("button", { name: "Yes, send to 14 cards" }));
    await waitFor(() => {
      expect(box).toHaveAttribute("readonly");
    });
    await act(async () => {
      answerPost(respond(SENT_NOW, 201));
      await Promise.resolve();
    });
    expect(await screen.findByText("The message is being sent to your customers.")).toBeInTheDocument();
  });

  it("drops a typed draft when a past message is sent again as the day's last message", async () => {
    stubApi((_path, method) => (method === "POST" ? RESENT_NOW : PAGE));
    render(<NotificationsPage />);
    fireEvent.input(await screen.findByRole("textbox", { name: "Message" }), { target: { value: "A draft" } });
    expect(leavingAsks()).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Send again: Closed on Friday" }));
    fireEvent.click(screen.getByRole("button", { name: "Yes, send again to 14 cards: Closed on Friday" }));
    await waitFor(() => {
      expect(screen.queryByRole("textbox", { name: "Message" })).toBeNull();
    });
    // The draft cannot be seen or sent any more: nothing is left to ask about.
    await waitFor(() => {
      expect(leavingAsks()).toBe(false);
    });
  });

  it("keeps a typed draft while a past message sent again is still going out, and shows it again once that one is sent", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let posted = false;
    stubApi((_path, method) => {
      if (method === "POST") {
        posted = true;
        return { ...RESENT_NOW, nextSendAt: null };
      }
      return posted ? { ...PAGE, total: 2, items: [{ ...RESENT_NOW.items[0], state: "sent", sentAt: "2026-12-10T10:00:00.000Z", recipients: 12, notified: 9 }, SENT] } : PAGE;
    });
    render(<NotificationsPage />);
    fireEvent.input(await screen.findByRole("textbox", { name: "Message" }), { target: { value: "A draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Send again: Closed on Friday" }));
    fireEvent.click(screen.getByRole("button", { name: "Yes, send again to 14 cards: Closed on Friday" }));
    expect(await screen.findByText("Your last message is still going out. You can send the next one once it is sent.")).toBeInTheDocument();
    expect(leavingAsks()).toBe(true);
    await act(() => vi.advanceTimersByTimeAsync(61_000));
    expect(await screen.findByRole("textbox", { name: "Message" })).toHaveValue("A draft");
    expect(leavingAsks()).toBe(true);
  });

  it("offers an empty box again for the day's second message, once the first is sent", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let posted = false;
    stubApi((_path, method) => {
      if (method === "POST") {
        posted = true;
        return FIRST_NOW;
      }
      return posted ? { ...PAGE, total: 2, items: [{ ...FIRST_NOW.items[0], state: "sent", sentAt: "2026-12-10T10:00:00.000Z", recipients: 12, notified: 9 }, SENT] } : PAGE;
    });
    render(<NotificationsPage />);
    fireEvent.input(await screen.findByRole("textbox", { name: "Message" }), { target: { value: "Hello" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    fireEvent.click(screen.getByRole("button", { name: "Yes, send to 14 cards" }));
    expect(await screen.findByText("The message is being sent to your customers.")).toBeInTheDocument();
    expect(screen.getByText("Your last message is still going out. You can send the next one once it is sent.")).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Message" })).toBeNull();
    expect(leavingAsks()).toBe(false);
    // The worker normally finishes within seconds: the page asks again after 5.
    await act(() => vi.advanceTimersByTimeAsync(6_000));
    expect(await screen.findByRole("textbox", { name: "Message" })).toHaveValue("");
    expect(screen.getByRole("button", { name: "Send again: Hello" })).toBeInTheDocument();
    expect(leavingAsks()).toBe(false);
  });

  it("keeps asking before leaving when the send fails, as the message is still typed", async () => {
    const refused = { code: "CONFLICT", message: "You already sent 2 messages for that day. You can send up to 2 messages a day.", retryable: false };
    vi.stubGlobal("fetch", vi.fn((_path: string, init?: RequestInit) => Promise.resolve(init?.method === "POST" ? respond(refused, 409) : respond(PAGE))));
    render(<NotificationsPage />);
    const box = await screen.findByRole("textbox", { name: "Message" });
    fireEvent.input(box, { target: { value: "Hello" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    fireEvent.click(screen.getByRole("button", { name: "Yes, send to 14 cards" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("You already sent 2 messages for that day.");
    expect(box).toHaveValue("Hello");
    expect(leavingAsks()).toBe(true);
  });

  it("lists a past message with its state and counts, and sends it again after a confirmation", async () => {
    const fetch = stubApi((_path, method) => (method === "POST" ? RESENT_NOW : PAGE));
    render(<NotificationsPage />);
    const row = within(await screen.findByRole("row", { name: /Closed on Friday/ }));
    expect(row.getByText("Sent")).toBeInTheDocument();
    expect(row.getByText("12")).toBeInTheDocument();
    expect(row.getByText("9")).toBeInTheDocument();
    // The time it went out, in the café's time zone.
    expect(row.getByText(dateFormat("en", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Beirut" }).format(new Date(SENT.sentAt)))).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: "Actions" })).toBeInTheDocument();
    // Send again is focusable, so the scroll area is not a stop of its own.
    expect(screen.queryByRole("region", { name: "Sent messages, page 1 of 1" })).toBeNull();

    const again = screen.getByRole("button", { name: "Send again: Closed on Friday" });
    expect(again).toHaveTextContent(/^Send again$/);
    fireEvent.click(again);
    expect(fetch).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Yes, send again to 14 cards: Closed on Friday" }));
    expect(await screen.findByText("The message is being sent to your customers.")).toBeInTheDocument();
    expect(sent(fetch, 1)).toEqual({ path: `/api/notifications/${SENT.id}/resend`, method: "POST", body: "{}" });
  });

  it("offers no Send and no Send again when the day's two messages are sent, and says when the next one can go", async () => {
    stubApi(() => TAKEN);
    render(<NotificationsPage />);
    await screen.findByRole("heading", { name: "Sent messages" });
    expect(screen.queryByRole("textbox", { name: "Message" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Send/ })).toBeNull();
    expect(screen.queryByRole("columnheader", { name: "Actions" })).toBeNull();
    // With nothing in it to focus, the table's scroll area takes focus itself, so a keyboard can scroll it.
    expect(screen.getByRole("region", { name: "Sent messages, page 1 of 1" })).toHaveAttribute("tabindex", "0");
    // The day taken is the one the midnight ends (a millisecond before it, as the page computes it), not the midnight's own date.
    const day = dateFormat("en", { dateStyle: "medium", timeZone: "Asia/Beirut" });
    const dayTaken = day.format(new Date(Date.parse(TAKEN.nextSendAt) - 1));
    expect(dayTaken).not.toBe(day.format(new Date(TAKEN.nextSendAt)));
    expect(screen.getByText(/^You already sent 2 messages for .+\. You can send the next one from .+\.$/)).toHaveTextContent(
      `You already sent 2 messages for ${dayTaken}. You can send the next one from ${dateFormat("en", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Beirut" }).format(new Date(TAKEN.nextSendAt))}.`,
    );
  });

  it("says the next message waits for the last one when an unfinished message blocks with no time", async () => {
    stubApi(() => ({ ...PAGE, blocked: "sent_for_day", nextSendAt: null }));
    render(<NotificationsPage />);
    expect(await screen.findByText("Your last message is still going out. You can send the next one once it is sent.")).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Message" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Send/ })).toBeNull();
    expect(screen.queryByText(/^You already sent/)).toBeNull();
  });

  it("says a suspended café cannot send", async () => {
    stubApi(() => ({ ...PAGE, blocked: "suspended" }));
    render(<NotificationsPage />);
    expect(await screen.findByText("Your café's plan is suspended. You cannot send messages.")).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Message" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Send/ })).toBeNull();
  });

  it("says the message is being sent until a reload shows it sent, then empties the notice", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const NEW = { ...SENT, id: "9c3e3c74-9e77-4c2a-9c7a-2f6e3d4c5b64", text: "Hello", state: "waiting", sentAt: null, recipients: null, notified: null };
    let posted = false;
    const fetch = stubApi((_path, method) => {
      if (method === "POST") {
        posted = true;
        return { ...TAKEN, items: [NEW, SENT] };
      }
      // Before the send: the page as it opens. After it: the reload finds the new message sent.
      return posted ? { ...TAKEN, items: [{ ...NEW, state: "sent", sentAt: "2026-12-10T10:00:00.000Z", recipients: 12, notified: 9 }, SENT] } : PAGE;
    });
    render(<NotificationsPage />);
    fireEvent.change(await screen.findByRole("textbox", { name: "Message" }), { target: { value: "Hello" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    fireEvent.click(screen.getByRole("button", { name: "Yes, send to 14 cards" }));
    // Right after the send is accepted, while the message waits.
    expect(await screen.findByText("The message is being sent to your customers.")).toBeInTheDocument();
    expect(fetch).toHaveBeenCalledTimes(2);
    // The minute's reload (a message is unfinished) shows it sent: the notice goes, its status region stays, empty.
    await act(() => vi.advanceTimersByTimeAsync(61_000));
    await waitFor(() => {
      expect(fetch).toHaveBeenCalledTimes(3);
    });
    expect(await within(screen.getByRole("row", { name: /Hello/ })).findByText("Sent")).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByText("The message is being sent to your customers.")).toBeNull();
    });
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
  });

  it("loads the list again every minute while a message is unfinished, keeps the draft and the focus, and stops once all are sent", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const sending = { ...SENT, state: "sending", recipients: null, notified: null };
    let loads = 0;
    // The second answer is the one the reload brings: the message is sent. Later ones stay the same.
    const fetch = stubApi(() => {
      loads += 1;
      return loads === 1 ? { ...PAGE, items: [sending] } : PAGE;
    });
    render(<NotificationsPage />);
    const box = await screen.findByRole("textbox", { name: "Message" });
    expect(within(screen.getByRole("row", { name: /Closed on Friday/ })).getByText("Sending")).toBeInTheDocument();
    fireEvent.change(box, { target: { value: "Hello" } });
    box.focus();
    expect(fetch).toHaveBeenCalledTimes(1);

    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(fetch).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(31_000));
    await waitFor(() => {
      expect(fetch).toHaveBeenCalledTimes(2);
    });
    expect(await within(screen.getByRole("row", { name: /Closed on Friday/ })).findByText("Sent")).toBeInTheDocument();
    // Nothing else moved: the same box with its draft and focus, no loading text, and the notice says nothing.
    expect(screen.getByRole("textbox", { name: "Message" })).toBe(box);
    expect(box).toHaveValue("Hello");
    expect(box).toHaveFocus();
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
    // Every message is sent: no more reloads.
    await act(() => vi.advanceTimersByTimeAsync(5 * 60_000));
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("loads the list again at the time the next send day opens, and shows the box then", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date("2026-12-10T21:59:00.000Z"));
    let loads = 0;
    const fetch = stubApi(() => {
      loads += 1;
      return loads === 1 ? TAKEN : PAGE;
    });
    render(<NotificationsPage />);
    await screen.findByText(/^You already sent 2 messages for /);
    expect(screen.queryByRole("textbox", { name: "Message" })).toBeNull();
    // The next send day opens at 22:00 UTC (midnight in Beirut), a minute from now: the reload comes a second after it.
    await act(() => vi.advanceTimersByTimeAsync(59_000));
    expect(fetch).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(await screen.findByRole("textbox", { name: "Message" })).toBeInTheDocument();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(/^You already sent 2 messages for /)).toBeNull();
  });

  it("loads the list again after 5 seconds, then 10, while a message still going out blocks with no time known", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let loads = 0;
    const fetch = stubApi(() => {
      loads += 1;
      return loads <= 2 ? { ...PAGE, blocked: "sent_for_day", nextSendAt: null } : PAGE;
    });
    render(<NotificationsPage />);
    expect(await screen.findByText("Your last message is still going out. You can send the next one once it is sent.")).toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(6_000));
    await waitFor(() => {
      expect(fetch).toHaveBeenCalledTimes(2);
    });
    expect(screen.queryByRole("textbox", { name: "Message" })).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(8_000));
    expect(fetch).toHaveBeenCalledTimes(2);
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    expect(await screen.findByRole("textbox", { name: "Message" })).toBeInTheDocument();
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("keeps the list when a reload fails, says nothing, and stops reloading once the page is closed", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const sending = { ...SENT, state: "sending", recipients: null, notified: null };
    const fetch = vi.fn((): Promise<Response> => Promise.reject(new TypeError("Failed to fetch")));
    fetch.mockImplementationOnce(() => Promise.resolve(respond({ ...PAGE, items: [sending] })));
    vi.stubGlobal("fetch", fetch);
    const { unmount } = render(<NotificationsPage />);
    await screen.findByRole("row", { name: /Closed on Friday/ });
    await act(() => vi.advanceTimersByTimeAsync(61_000));
    await waitFor(() => {
      expect(fetch).toHaveBeenCalledTimes(2);
    });
    // The failure of the reload is not shown: no alert, and the list stays.
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("row", { name: /Closed on Friday/ })).toBeInTheDocument();
    unmount();
    await act(() => vi.advanceTimersByTimeAsync(5 * 60_000));
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("shows a waiting message as planned for its day, with no counts", async () => {
    stubApi(() => ({ ...PAGE, items: [{ ...SENT, text: "Open late", state: "waiting", sendDay: "2026-12-11", sentAt: null, recipients: null, notified: null }] }));
    render(<NotificationsPage />);
    const row = within(await screen.findByRole("row", { name: /Open late/ }));
    expect(row.getByText(/^Planned for /)).toHaveTextContent(`Planned for ${dateFormat("en", { dateStyle: "medium", timeZone: "UTC" }).format(new Date("2026-12-11T00:00:00Z"))}`);
    expect(row.getByText("Waiting")).toBeInTheDocument();
    expect(row.getAllByText("–")).toHaveLength(2);
  });

  it("says when there are no messages yet", async () => {
    stubApi(() => ({ ...PAGE, items: [], total: 0 }));
    render(<NotificationsPage />);
    expect(await screen.findByText("No messages yet.")).toBeInTheDocument();
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.queryByRole("navigation", { name: "Pages" })).toBeNull();
  });

  it("pages through the history 20 at a time", async () => {
    const fetch = stubApi((path) => {
      const page = Number(new URL(path, "http://localhost").searchParams.get("page"));
      return { ...PAGE, total: 21, page, items: [{ ...SENT, text: `Message on page ${String(page)}` }] };
    });
    render(<NotificationsPage />);
    expect(await screen.findByText("Page 1 of 2")).toBeInTheDocument();
    expect(screen.getByRole("table", { name: "Sent messages, page 1 of 2" })).toBeInTheDocument();
    expect(fetch.mock.calls[0]?.[0]).toBe("/api/notifications?page=1");
    const previous = screen.getByRole("button", { name: "Previous" });
    expect(previous).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(previous);
    expect(fetch).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(await screen.findByRole("table", { name: "Sent messages, page 2 of 2" })).toBeInTheDocument();
    expect(fetch.mock.calls[1]?.[0]).toBe("/api/notifications?page=2");
    expect(screen.getByRole("cell", { name: "Message on page 2" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Next" })).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("button", { name: "Previous" })).not.toHaveAttribute("aria-disabled");
  });
});
