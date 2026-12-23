import {
  NOTIFICATION_MAX_LENGTH,
  cleanNotificationText,
  notificationCreateSchema,
  notificationsPageSchema,
  plural,
  type Notification,
  type NotificationsPage as NotificationsData,
} from "@cafe-loyalty/shared";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { apiRequest } from "./api.js";
import { ConfirmButton, Form, FormError, Notice, useSubmit } from "./forms.js";
import { dateFormat, useApiText, useLang, useT } from "./i18n.js";
import { PageStatus, useApiData } from "./session.js";
import { useUnsavedChanges } from "./unsaved-changes.js";

const AR = {
  "Push notifications": "الإشعارات",
  "Send a short message to your customers' wallet cards.": "أرسل رسالة قصيرة إلى بطاقات المحفظة لدى الزبائن.",
  "The message goes to customers who accepted offers and have your card in Apple Wallet or Google Wallet.":
    "تصل الرسالة إلى الزبائن الذين وافقوا على العروض ولديهم بطاقتك في Apple Wallet أو Google Wallet.",
  "A customer who already got 2 notifications today sees the message on the card, but gets no lock-screen notification.":
    "الزبون الذي وصله إشعاران اليوم يرى الرسالة على البطاقة، لكن لا يصله إشعار على شاشة القفل.",
  "You can send up to 2 messages a day. The card shows the newest one.": "يمكنك إرسال رسالتين في اليوم كحد أقصى. تظهر على البطاقة أحدث رسالة.",
  "New message": "رسالة جديدة",
  Message: "الرسالة",
  "Plain text, 1 to 150 characters. Customers see it as you write it.": "نص عادي، من 1 إلى 150 حرفاً. يراه الزبائن كما تكتبه.",
  "{count} of 150 characters": "{count} من 150 حرفاً",
  Send: "إرسال",
  "The message is being sent to your customers.": "يجري إرسال الرسالة إلى زبائنك.",
  "You already sent 2 messages for {day}. You can send the next one from {time}.": "سبق أن أرسلت رسالتين ليوم {day}. يمكنك إرسال الرسالة التالية ابتداءً من {time}.",
  "Your café's plan is suspended. You cannot send messages.": "خطة مقهاك موقوفة. لا يمكنك إرسال الرسائل.",
  "Your last message is still going out. You can send the next one once it is sent.": "رسالتك الأخيرة لا تزال قيد الإرسال. يمكنك إرسال الرسالة التالية بعد أن تُرسل.",
  "Sent messages": "الرسائل المرسلة",
  "Sent messages, page {page} of {pages}": "الرسائل المرسلة، الصفحة {page} من {pages}",
  "No messages yet.": "لا رسائل بعد.",
  "Sent at": "وقت الإرسال",
  State: "الحالة",
  "Cards reached": "البطاقات التي وصلتها",
  Notified: "وصلها إشعار",
  Actions: "الإجراءات",
  "Planned for {day}": "مقرّرة ليوم {day}",
  Waiting: "بالانتظار",
  Sending: "قيد الإرسال",
  Sent: "أُرسلت",
  "Send again": "إرسال مجدداً",
  "Send again: {text}": "إرسال مجدداً: {text}",
  Pages: "الصفحات",
  Previous: "السابقة",
  Next: "التالية",
  "Page {page} of {pages}": "الصفحة {page} من {pages}",
} as const;

const SEND_TO = {
  en: { one: "Yes, send to {n} card", other: "Yes, send to {n} cards" },
  ar: { one: "نعم، أرسل إلى بطاقة واحدة", two: "نعم، أرسل إلى بطاقتين", few: "نعم، أرسل إلى {n} بطاقات", other: "نعم، أرسل إلى {n} بطاقة" },
};
const SEND_AGAIN_TO = {
  en: { one: "Yes, send again to {n} card", other: "Yes, send again to {n} cards" },
  ar: {
    one: "نعم، أرسل مجدداً إلى بطاقة واحدة",
    two: "نعم، أرسل مجدداً إلى بطاقتين",
    few: "نعم، أرسل مجدداً إلى {n} بطاقات",
    other: "نعم، أرسل مجدداً إلى {n} بطاقة",
  },
};

/** The list loads again this often while a message is unfinished or blocks the next one (see the page). */
const REFRESH_MS = 60 * 1000;

/** The first reload while the last message still going out hides the box: the worker normally finishes within seconds. Each next wait doubles, up to REFRESH_MS. */
const GOING_OUT_FIRST_MS = 5 * 1000;

const STATES = { waiting: "Waiting", sending: "Sending", sent: "Sent" } as const;

/** `/notifications`: the owner's short messages to the customers' wallet cards, up to two a day, with the messages sent so far. */
export function NotificationsPage() {
  const t = useT(AR);
  const api = useApiText();
  const lang = useLang();
  const id = useId();
  const [page, setPage] = useState(1);
  const [reloadKey, setReloadKey] = useState(0);
  const [state, setData, retry] = useApiData(`/api/notifications?page=${String(page)}`, notificationsPageSchema, reloadKey);
  const { pending, error, done, submit, clearDone } = useSubmit();
  /** The message the last accepted send made (the answer's first item), whose sending the notice reports. */
  const [sentId, setSentId] = useState<string | null>(null);
  // Kept here, not in the form: the form comes and goes with the send restriction, and the draft stays with the page.
  const unsaved = useUnsavedChanges();
  const [text, setText] = useState("");
  /** The schema's message for the box, in English as the schema gives it. */
  const [problem, setProblem] = useState<string | null>(null);
  const box = useRef<HTMLTextAreaElement>(null);

  // The answer to a send is the first page, where the new message is: the pager goes back to it.
  const change = async (path: string, body?: unknown) => {
    const answer = await apiRequest("POST", path, notificationsPageSchema, body);
    setData(answer);
    setSentId(answer.items[0]?.id ?? null);
    setPage(1);
  };
  const send = () => {
    const parsed = notificationCreateSchema.safeParse({ text });
    if (!parsed.success) {
      setProblem(parsed.error.issues[0]?.message ?? "Write the message.");
      box.current?.focus();
      return;
    }
    setProblem(null);
    // A successful send clears the leave warning, a failed one keeps it with the text.
    unsaved.submit(() => {
      void submit(() => change("/api/notifications", parsed.data)).then((result) => {
        if (result.ok) {
          // The box is locked while the request is on its way, so this is the text that was sent.
          setText("");
        }
      });
    });
  };

  // The last list loaded, kept while a reload of the same page fails: the owner did nothing, so nothing is shown or
  // announced, and the next reload tries again (state from an earlier render, set during this one).
  const [lastLoaded, setLastLoaded] = useState<NotificationsData | null>(null);
  if (state.status === "loaded" && state.data !== lastLoaded) {
    setLastLoaded(state.data);
  }
  const data = state.status === "loaded" ? state.data : state.status === "failed" && lastLoaded?.page === page ? lastLoaded : null;

  // "Being sent" holds until a reload shows that message sent; the notice is then emptied. Its status region stays, and
  // an emptied region announces nothing.
  const sentShown = sentId !== null && data?.items.some((item) => item.id === sentId && item.state === "sent") === true;
  useEffect(() => {
    if (done && sentShown) {
      clearDone();
    }
  }, [done, sentShown, clearDone]);

  // What the list shows can change with no action of the owner: a message gets sent, and the café's midnight opens the
  // next send day. One timer, set again by each reload (and by a change in what is waited for): at `nextSendAt`, and about
  // every minute while a message is unfinished; while one still going out hides the box, after 5 seconds, then 10, 20 and 40,
  // then every minute (a worker outage). A reload
  // sets no loading state and replaces only the list, so the draft, the focus and the status regions stay as they are.
  const nextSendAt = data?.nextSendAt ?? null;
  const goingOut = data?.blocked === "sent_for_day" && data.nextSendAt === null;
  const unfinished = data !== null && (goingOut || data.items.some((item) => item.state !== "sent"));
  const goingOutReloads = useRef(0);
  useEffect(() => {
    const waits: number[] = [];
    if (nextSendAt !== null) {
      // A second after it, so the server has the new day too; a time already past (clocks differ) waits a minute.
      const until = Date.parse(nextSendAt) - Date.now();
      waits.push(until > 0 ? until + 1000 : REFRESH_MS);
    }
    if (unfinished) {
      waits.push(REFRESH_MS);
    }
    if (goingOut) {
      waits.push(GOING_OUT_FIRST_MS * 2 ** goingOutReloads.current);
      goingOutReloads.current += 1;
    } else {
      goingOutReloads.current = 0;
    }
    if (waits.length === 0) {
      return;
    }
    const timer = setTimeout(() => {
      setReloadKey((key) => key + 1);
      // setTimeout fires at once for a wait past 2^31 ms (a browser clock weeks behind): that would reload in a loop.
    }, Math.min(...waits, 2 ** 31 - 1));
    return () => {
      clearTimeout(timer);
    };
  }, [nextSendAt, unfinished, goingOut, reloadKey]);

  // A draft the page no longer shows cannot be seen, changed or sent: the day's last message was taken (a past message
  // sent again, a send from another tab or phone). It is dropped, and with it the question before leaving (state set
  // during this render, as above). While a message is only still going out the draft is kept: the box comes back with it.
  if (data !== null && (data.blocked === "suspended" || data.nextSendAt !== null) && (text !== "" || unsaved.dirty || problem !== null)) {
    setText("");
    // Its error goes with it: the box, when it comes back, is empty and has nothing wrong.
    setProblem(null);
    unsaved.reset();
  }

  let content: ReactNode = null;
  if (data === null) {
    content = <PageStatus state={state} onRetry={retry} />;
  } else {
    const pages = Math.max(1, Math.ceil(data.total / data.pageSize));
    // Until the page asked for answers, the one shown is the previous one: paging from it would skip pages.
    const answered = data.page === page;
    const go = (to: number) => {
      if (answered && to >= 1 && to <= pages && to !== page) {
        setPage(to);
      }
    };
    const time = dateFormat(lang, { dateStyle: "medium", timeStyle: "short", timeZone: data.timeZone });
    const day = dateFormat(lang, { dateStyle: "medium", timeZone: "UTC" });
    // A message's day is a calendar date: read as UTC, it stays the same day in every time zone.
    const dayOf = (date: string) => day.format(new Date(`${date}T00:00:00Z`));
    const canSend = data.blocked === "none";
    // The text the schema checks, in code points as the schema and the database count them: an emoji is one character, not two UTF-16 units.
    const count = Array.from(cleanNotificationText(text)).length;
    const hintId = `${id}-hint`;
    const counterId = `${id}-counter`;
    const errorId = `${id}-error`;
    const caption = t("Sent messages, page {page} of {pages}", { page: String(data.page), pages: String(pages) });
    content = (
      <>
        {canSend ? (
          <Form aria-labelledby={`${id}-title`} className="card" unsaved={unsaved}>
            <h3 id={`${id}-title`}>
              {t("New message")}
            </h3>
            <div className="field">
              <label htmlFor={`${id}-text`}>{t("Message")}</label>
              <textarea
                ref={box}
                id={`${id}-text`}
                name="text"
                rows={3}
                dir="auto"
                // A cap on everything typed or pasted, in UTF-16 units as the browser counts: twice the limit, so that 150
                // emoji (two units each) fit. The schema keeps the limit of 150, on the cleaned text. A text with many
                // invisible characters, which the cleaning drops, can reach this cap before 150: the owner then sees it stop.
                maxLength={2 * NOTIFICATION_MAX_LENGTH}
                // Locked while a send is on its way: what is typed then could not be told from the text that was sent.
                readOnly={pending}
                value={text}
                onChange={(event) => {
                  setText(event.target.value);
                  setProblem(null);
                }}
                aria-invalid={problem === null ? undefined : true}
                aria-describedby={problem === null ? `${hintId} ${counterId}` : `${hintId} ${counterId} ${errorId}`}
              />
              <p id={hintId} className="hint">
                {t("Plain text, 1 to 150 characters. Customers see it as you write it.")}
              </p>
              {/* A plain paragraph, not a live region: it would speak on each key. */}
              <p id={counterId} className="hint">
                {t("{count} of 150 characters", { count })}
              </p>
              {problem === null ? null : (
                <p id={errorId} role="alert" className="field-error">
                  {api(problem)}
                </p>
              )}
            </div>
            <ConfirmButton className="primary" label={t("Send")} confirmLabel={plural(lang, SEND_TO, data.audience)} pending={pending} onConfirm={send} />
          </Form>
        ) : data.blocked === "suspended" ? (
          <p>{t("Your café's plan is suspended. You cannot send messages.")}</p>
        ) : data.nextSendAt === null ? (
          // Only a message still going out blocks: the next send waits for it, not for a time.
          <p>{t("Your last message is still going out. You can send the next one once it is sent.")}</p>
        ) : (
          // The café's midnight that ends the day taken: the café's date a millisecond before it is the day.
          <p>
            {t("You already sent 2 messages for {day}. You can send the next one from {time}.", {
              day: dateFormat(lang, { dateStyle: "medium", timeZone: data.timeZone }).format(new Date(Date.parse(data.nextSendAt) - 1)),
              time: time.format(new Date(data.nextSendAt)),
            })}
          </p>
        )}
        <h3>{t("Sent messages")}</h3>
        {data.items.length === 0 ? (
          <p className="empty">{t("No messages yet.")}</p>
        ) : (
          // Without Send again the table has nothing to focus: the wrapper takes focus itself, so a keyboard can scroll a table wider than the screen (WCAG 2.1.1).
          <div className="table-scroll" tabIndex={canSend ? undefined : 0} role={canSend ? undefined : "region"} aria-label={canSend ? undefined : caption}>
            <table>
              <caption>{caption}</caption>
              <thead>
                <tr>
                  <th scope="col">{t("Message")}</th>
                  <th scope="col">{t("Sent at")}</th>
                  <th scope="col">{t("State")}</th>
                  <th scope="col">{t("Cards reached")}</th>
                  <th scope="col">{t("Notified")}</th>
                  {canSend ? <th scope="col">{t("Actions")}</th> : null}
                </tr>
              </thead>
              <tbody>
                {data.items.map((item: Notification) => (
                  <tr key={item.id}>
                    <td dir="auto">{item.text}</td>
                    <td>
                      {item.sentAt === null ? t("Planned for {day}", { day: dayOf(item.sendDay) }) : <time dateTime={item.sentAt}>{time.format(new Date(item.sentAt))}</time>}
                    </td>
                    <td>
                      <span className="badge">{t(STATES[item.state])}</span>
                    </td>
                    <td>{item.recipients ?? "–"}</td>
                    <td>{item.notified ?? "–"}</td>
                    {canSend ? (
                      <td>
                        <ConfirmButton
                          label={t("Send again")}
                          name={t("Send again: {text}", { text: item.text })}
                          confirmLabel={plural(lang, SEND_AGAIN_TO, data.audience)}
                          confirmName={`${plural(lang, SEND_AGAIN_TO, data.audience)}: ${item.text}`}
                          pending={pending}
                          onConfirm={() => {
                            void submit(() => change(`/api/notifications/${item.id}/resend`));
                          }}
                        />
                      </td>
                    ) : null}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {pages > 1 ? (
          <nav aria-label={t("Pages")} className="actions">
            {/* aria-disabled, not removed: the keyboard stays on the button at the first and last page. */}
            <button
              type="button"
              aria-disabled={!answered || page === 1 || undefined}
              onClick={() => {
                go(page - 1);
              }}
            >
              {t("Previous")}
            </button>
            <span>{t("Page {page} of {pages}", { page: String(page), pages: String(pages) })}</span>
            <button
              type="button"
              aria-disabled={!answered || page === pages || undefined}
              onClick={() => {
                go(page + 1);
              }}
            >
              {t("Next")}
            </button>
          </nav>
        ) : null}
      </>
    );
  }

  return (
    <section aria-labelledby="notifications-page-title">
      <h2 id="notifications-page-title" tabIndex={-1} data-focus-after-change>
        {t("Push notifications")}
      </h2>
      <p className="page-intro">{t("Send a short message to your customers' wallet cards.")}</p>
      <ul>
        <li>{t("The message goes to customers who accepted offers and have your card in Apple Wallet or Google Wallet.")}</li>
        <li>{t("A customer who already got 2 notifications today sees the message on the card, but gets no lock-screen notification.")}</li>
        <li>{t("You can send up to 2 messages a day. The card shows the newest one.")}</li>
      </ul>
      <Notice>{done ? t("The message is being sent to your customers.") : null}</Notice>
      <FormError message={error} />
      {content}
    </section>
  );
}
