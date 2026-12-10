import { membersPageSchema, plural, type Member } from "@cafe-loyalty/shared";
import { useRef, useState, type ReactNode } from "react";
import { apiRequest, isStale, noContent } from "./api.js";
import { ConfirmButton, Field, FormError, Notice, useSubmit } from "./forms.js";
import { dateFormat, useLang, useT } from "./i18n.js";
import { PageStatus, useApiData } from "./session.js";

const AR = {
  Customers: "الزبائن",
  "Customers of {name}": "زبائن {name}",
  "Everyone with a loyalty card here, newest first. Search with part of a name, or with a full email address or mobile number.":
    "كل من لديه بطاقة ولاء هنا، الأحدث أولاً. ابحث بجزء من اسم، أو ببريد إلكتروني كامل أو برقم جوال كامل.",
  "A customer who joined before the privacy notice changed shows only their name: they were told the café does not see their number or email.":
    "الزبون الذي انضم قبل تغيير إشعار الخصوصية يظهر باسمه فقط: فقد قيل له إن المقهى لا يرى رقمه ولا بريده الإلكتروني.",
  "Search customers": "البحث في الزبائن",
  "Part of a name, or a full email address, or a full mobile number such as 70 123 456.": "جزء من اسم، أو بريد إلكتروني كامل، أو رقم جوال كامل مثل ⁦70 123 456⁩.",
  Search: "بحث",
  "Show all": "عرض الكل",
  Name: "الاسم",
  "Mobile number": "رقم الجوال",
  Email: "البريد الإلكتروني",
  Stamps: "الأختام",
  Joined: "تاريخ الانضمام",
  "No name given": "لا اسم",
  "Not shared": "غير مُشارَك",
  None: "لا يوجد",
  "Number not linked: another card here uses it.": "الرقم غير مرتبط: تستخدمه بطاقة أخرى هنا.",
  "Customers, page {page} of {pages}": "الزبائن، الصفحة {page} من {pages}",
  "No customers yet. People who sign up with your café's QR code appear here.": "لا زبائن بعد. يظهر هنا من يسجّلون برمز QR الخاص بمقهاك.",
  "No customers match this search.": "لا زبائن يطابقون هذا البحث.",
  Pages: "الصفحات",
  Previous: "السابقة",
  Next: "التالية",
  "Page {page} of {pages}": "الصفحة {page} من {pages}",
  "Number disputed since {date}": "الرقم متنازع عليه منذ {date}",
  "A number is disputed when someone else signed up here with the same number. The counter then refuses stamps by number for that card; its QR code still works.":
    "يصبح الرقم متنازعاً عليه عندما يسجّل شخص آخر هنا بالرقم نفسه. عندها يرفض الكاونتر الأختام بالرقم لتلك البطاقة، ويبقى رمز QR الخاص بها يعمل.",
  "Confirm a number only when you know that the card's holder owns it: the dispute is then cleared. The counter takes the number again once that card has been scanned by its QR code at least once.":
    "أكّد الرقم فقط إذا كنت تعرف أن صاحب البطاقة هو صاحب الرقم: عندها يُزال النزاع. ويقبل الكاونتر الرقم من جديد بعد أن تُمسح تلك البطاقة برمز QR الخاص بها مرة واحدة على الأقل.",
  "Confirm the number": "تأكيد الرقم",
  "Confirm the number of {name}": "تأكيد الرقم للزبون {name}",
  "Yes, it is their number": "نعم، هذا رقمه",
  "Yes, it is their number: {name}": "نعم، هذا رقمه: {name}",
  "Confirm the number of the customer who joined on {date}": "تأكيد الرقم للزبون الذي انضم في {date}",
  "Yes, it is their number: the customer who joined on {date}": "نعم، هذا رقمه: الزبون الذي انضم في {date}",
  "The number is confirmed and its dispute is cleared. If this card was never scanned at the counter, scan its QR code once: after that, stamps by number work.":
    "تم تأكيد الرقم وأُزيل النزاع عنه. إذا لم تُمسح هذه البطاقة في الكاونتر من قبل، فامسح رمز QR الخاص بها مرة واحدة: بعدها تعمل الأختام بالرقم.",
  Actions: "الإجراءات",
  "Deleting a customer cannot be undone: their card, their stamps and any reward due are lost. Their wallet pass stays on their phone but no longer updates, and a visit scanned with it is refused.":
    "حذف الزبون لا يمكن التراجع عنه: تُفقد بطاقته وأختامه وأي مكافأة مستحقة له. تبقى بطاقته في المحفظة على هاتفه لكنها لا تُحدَّث بعد ذلك، وتُرفض أي زيارة تُمسح بها.",
  "Delete customer": "حذف الزبون",
  "Delete customer: {name}": "حذف الزبون: {name}",
  "Delete customer: joined on {date}": "حذف الزبون: انضم في {date}",
  "Yes, delete for good": "نعم، احذف نهائياً",
  "Yes, delete for good: {name}": "نعم، احذف نهائياً: {name}",
  "Yes, delete for good: joined on {date}": "نعم، احذف نهائياً: انضم في {date}",
  "The customer is deleted.": "تم حذف الزبون.",
} as const;

/** The id of the text that says what deleting a member does, read with each of its buttons. */
const DELETE_HINT = "members-delete-hint";
/** The id of the text that says what confirming a disputed number does, read with each of its buttons. */
const DISPUTE_HINT = "members-dispute-hint";

const FOUND = {
  en: { one: "{n} customer.", other: "{n} customers." },
  ar: { one: "زبون واحد.", two: "زبونان.", few: "{n} زبائن.", other: "{n} زبوناً." },
};

/** `onConfirm`, for the owner only: confirms that a disputed number is this member's. `onDelete`: deletes the member, for good. */
function Row({ member, pending, onConfirm, onDelete }: { member: Member; pending: boolean; onConfirm?: (() => void) | undefined; onDelete?: (() => void) | undefined }) {
  const t = useT(AR);
  const lang = useLang();
  // Each member's buttons have a name of their own: the member's, or, without one, when they joined (to the minute).
  const joined = dateFormat(lang, { dateStyle: "medium", timeStyle: "short" }).format(new Date(member.joinedAt));
  const named =
    member.name === null
      ? { name: t("Confirm the number of the customer who joined on {date}", { date: joined }), confirmName: t("Yes, it is their number: the customer who joined on {date}", { date: joined }) }
      : { name: t("Confirm the number of {name}", { name: member.name }), confirmName: t("Yes, it is their number: {name}", { name: member.name }) };
  const deleteNamed =
    member.name === null
      ? { name: t("Delete customer: joined on {date}", { date: joined }), confirmName: t("Yes, delete for good: joined on {date}", { date: joined }) }
      : { name: t("Delete customer: {name}", { name: member.name }), confirmName: t("Yes, delete for good: {name}", { name: member.name }) };
  return (
    // Each cell names its column (`data-label`): below the wide layout a row is a card, its cells labelled lines (styles.css).
    <tr>
      <td data-label={t("Name")}>{member.name === null ? t("No name given") : <bdi>{member.name}</bdi>}</td>
      <td data-label={t("Mobile number")}>
        {!member.contactShared ? t("Not shared") : member.phoneWaiting ? t("Number not linked: another card here uses it.") : member.phone === null ? t("None") : <bdi dir="ltr">{member.phone}</bdi>}
        {member.phoneDisputedAt === null ? null : (
          <span className="member-dispute">
            <span className="badge badge-warning">{t("Number disputed since {date}", { date: dateFormat(lang, { dateStyle: "medium" }).format(new Date(member.phoneDisputedAt)) })}</span>
            {onConfirm === undefined ? null : (
              <ConfirmButton label={t("Confirm the number")} confirmLabel={t("Yes, it is their number")} {...named} pending={pending} onConfirm={onConfirm} describedBy={DISPUTE_HINT} />
            )}
          </span>
        )}
      </td>
      <td data-label={t("Email")}>{!member.contactShared ? t("Not shared") : member.email === null ? t("None") : <bdi dir="ltr">{member.email}</bdi>}</td>
      <td data-label={t("Stamps")}>{member.stamps}</td>
      <td data-label={t("Joined")}>
        <time dateTime={member.joinedAt}>{dateFormat(lang, { dateStyle: "medium" }).format(new Date(member.joinedAt))}</time>
      </td>
      {onDelete === undefined ? null : (
        <td data-label={t("Actions")}>
          <ConfirmButton label={t("Delete customer")} confirmLabel={t("Yes, delete for good")} {...deleteNamed} pending={pending} onConfirm={onDelete} describedBy={DELETE_HINT} />
        </td>
      )}
    </tr>
  );
}

/**
 * The café's members with their names, numbers and emails, a page at a time, with a search: the owner's `/members`
 * (`POST /api/members`) and the operator's `/admin/cafes/<id>/members`. Never on the counter: staff see a member only by
 * their card. Both see which numbers are disputed; with `clearDisputePath` (the owner's page) each has a button that
 * confirms the number is its member's, at the address this gives for the member's card. With `deletePath` (both pages)
 * each member has a button that deletes them, for good, after asking again.
 */
export function MembersPage({
  endpoint,
  cafeName,
  back,
  clearDisputePath,
  deletePath,
}: {
  endpoint: string;
  cafeName?: string;
  back?: ReactNode;
  clearDisputePath?: (cardId: string) => string;
  deletePath?: (cardId: string) => string;
}) {
  const t = useT(AR);
  const lang = useLang();
  const { pending, error, submit } = useSubmit();
  // The search and page a number was confirmed on: its notice goes when another search or page is asked for.
  const [confirmedOn, setConfirmedOn] = useState<{ query: string; page: number } | null>(null);
  // A member was just deleted: said until the next search, page or action (the request itself may change meanwhile,
  // when the last member of the last page went).
  const [deleted, setDeleted] = useState(false);
  const [typed, setTyped] = useState("");
  const form = useRef<HTMLFormElement>(null);
  const [request, setRequest] = useState<{ query: string; page: number }>({ query: "", page: 1 });
  // Counts the numbers confirmed: the members are then loaded again, so a search or page that was already on its way,
  // and read the mark before it was cleared, is dropped (useApiData) and never puts the mark back.
  const [reload, setReload] = useState(0);
  const [state, setPage, retry] = useApiData(endpoint, membersPageSchema, reload, request);
  const deleteMember = (member: Member, path: string) => {
    setConfirmedOn(null);
    setDeleted(false);
    void submit(() => apiRequest("DELETE", path, noContent)).then((result) => {
      if (result.ok) {
        // At once: the member leaves the page shown and the count. The members are then loaded again, which fills the
        // page from the next one, and goes back a page when this was the last member of the last page.
        setPage((current) => {
          const items = current.items.filter((item) => item.cardId !== member.cardId);
          return { ...current, items, total: Math.max(0, current.total - (current.items.length - items.length)) };
        });
        setReload((count) => count + 1);
        setDeleted(true);
      } else if (isStale(result.error)) {
        // Deleted meanwhile, from another tab or by the customer (the message says the card does not exist): the list
        // is loaded again and no longer shows it.
        setReload((count) => count + 1);
      }
    });
  };
  const confirmNumber = (member: Member, path: string) => {
    setConfirmedOn(null);
    setDeleted(false);
    // The dispute the owner sees and confirms, by its time as the list gave it: the server clears that one only.
    void submit(() => apiRequest("POST", path, noContent, { phoneDisputedAt: member.phoneDisputedAt })).then((result) => {
      if (result.ok) {
        // At once, in the page shown: the mark the owner confirmed goes. A newer one (someone signed up with the number
        // again while the answer was on its way, and a search showed it) is another dispute, and stays.
        setPage((current) => ({
          ...current,
          items: current.items.map((item) => (item.cardId === member.cardId && item.phoneDisputedAt === member.phoneDisputedAt ? { ...item, phoneDisputedAt: null } : item)),
        }));
        setReload((count) => count + 1);
        setConfirmedOn(request);
      } else if (isStale(result.error)) {
        // The number was disputed again since this list was loaded (the message says so), or the card is gone: the
        // list is loaded again, so the owner sees the newer mark and confirms it knowingly.
        setReload((count) => count + 1);
      }
    });
  };
  // A page past the last one (members deleted while paging) answers with no members and a single page: rather than say
  // "No members yet" with no way to page back, the page asks for the last page there is.
  // What is shown answers what was last asked. Until a new search or page answers, the shown one is the previous
  // request's: paging from it would mix the two (the new search with the old search's page), so it waits.
  const answered = state.status === "loaded" && state.data.query === request.query && state.data.page === request.page;
  const lastPage = state.status === "loaded" ? Math.max(1, Math.ceil(state.data.total / state.data.pageSize)) : 1;
  if (answered && state.data.page > lastPage) {
    // During render, as React adjusts state from what was rendered: the request changes, so this runs once.
    setRequest({ ...request, page: lastPage });
  }

  let content: ReactNode;
  // An empty list that answers an earlier request (the page past the end, until the last page answers) says nothing yet.
  if (state.status !== "loaded" || (!answered && state.data.items.length === 0) || (answered && state.data.page > lastPage)) {
    content = <PageStatus state={state.status === "loaded" ? { status: "loading" } : state} onRetry={retry} />;
  } else {
    const { items, total, query, page, pageSize } = state.data;
    const pages = Math.max(1, Math.ceil(total / pageSize));
    const go = (to: number) => {
      if (answered && to >= 1 && to <= pages && to !== page) {
        setDeleted(false);
        setRequest((current) => ({ ...current, page: to }));
      }
    };
    content = (
      <>
        <p aria-live="polite">{plural(lang, FOUND, total)}</p>
        <FormError message={error} />
        {deletePath === undefined || items.length === 0 ? null : (
          <p id={DELETE_HINT} className="page-intro">
            {t("Deleting a customer cannot be undone: their card, their stamps and any reward due are lost. Their wallet pass stays on their phone but no longer updates, and a visit scanned with it is refused.")}
          </p>
        )}
        {items.some((member) => member.phoneDisputedAt !== null) ? (
          <p id={DISPUTE_HINT} className="page-intro">
            {t("A number is disputed when someone else signed up here with the same number. The counter then refuses stamps by number for that card; its QR code still works.")}
            {clearDisputePath === undefined ? null : ` ${t("Confirm a number only when you know that the card's holder owns it: the dispute is then cleared. The counter takes the number again once that card has been scanned by its QR code at least once.")}`}
          </p>
        ) : null}
        {items.length === 0 ? (
          <p className="empty">{query === "" ? t("No customers yet. People who sign up with your café's QR code appear here.") : t("No customers match this search.")}</p>
        ) : (
          <div className="table-scroll">
            <table className="members-table">
              <caption>{t("Customers, page {page} of {pages}", { page: String(page), pages: String(pages) })}</caption>
              <thead>
                <tr>
                  <th scope="col">{t("Name")}</th>
                  <th scope="col">{t("Mobile number")}</th>
                  <th scope="col">{t("Email")}</th>
                  <th scope="col">{t("Stamps")}</th>
                  <th scope="col">{t("Joined")}</th>
                  {deletePath === undefined ? null : <th scope="col">{t("Actions")}</th>}
                </tr>
              </thead>
              <tbody>
                {items.map((member) => (
                  <Row
                    key={member.cardId}
                    member={member}
                    pending={pending}
                    onConfirm={
                      clearDisputePath === undefined
                        ? undefined
                        : () => {
                            confirmNumber(member, clearDisputePath(member.cardId));
                          }
                    }
                    onDelete={
                      deletePath === undefined
                        ? undefined
                        : () => {
                            deleteMember(member, deletePath(member.cardId));
                          }
                    }
                  />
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
    <section aria-labelledby="members-page-title">
      {back}
      <h2 id="members-page-title" tabIndex={-1} data-focus-after-change>
        {cafeName === undefined ? t("Customers") : t("Customers of {name}", { name: cafeName })}
      </h2>
      <p className="page-intro">
        {t("Everyone with a loyalty card here, newest first. Search with part of a name, or with a full email address or mobile number.")}{" "}
        {t("A customer who joined before the privacy notice changed shows only their name: they were told the café does not see their number or email.")}
      </p>
      <form
        ref={form}
        role="search"
        className="stack members-search"
        onSubmit={(event) => {
          event.preventDefault();
          setDeleted(false);
          setRequest({ query: typed.trim(), page: 1 });
        }}
      >
        <Field
          label={t("Search customers")}
          name="query"
          type="text"
          autoComplete="off"
          value={typed}
          onChange={setTyped}
          hint={t("Part of a name, or a full email address, or a full mobile number such as 70 123 456.")}
          maxLength={254}
          optional
        />
        <div className="actions">
          <button type="submit">{t("Search")}</button>
          {request.query === "" ? null : (
            <button
              type="button"
              onClick={() => {
                setTyped("");
                setDeleted(false);
                setRequest({ query: "", page: 1 });
                // This button goes with the search: the keyboard moves to the search box.
                form.current?.querySelector<HTMLInputElement>('input[name="query"]')?.focus();
              }}
            >
              {t("Show all")}
            </button>
          )}
        </div>
      </form>
      {/* Always in the page, also while the list loads again after a deletion, so its text is announced when it changes. */}
      <Notice>{deleted ? t("The customer is deleted.") : confirmedOn === request ? t("The number is confirmed and its dispute is cleared. If this card was never scanned at the counter, scan its QR code once: after that, stamps by number work.") : null}</Notice>
      {content}
    </section>
  );
}
