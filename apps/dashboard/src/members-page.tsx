import { membersPageSchema, plural, type Member } from "@cafe-loyalty/shared";
import { useRef, useState, type ReactNode } from "react";
import { Field } from "./forms.js";
import { dateFormat, useLang, useT } from "./i18n.js";
import { PageStatus, useApiData } from "./session.js";

const AR = {
  Members: "الأعضاء",
  "Members of {name}": "أعضاء {name}",
  "Everyone with a loyalty card here, newest first. Search with part of a name or email, or with a full mobile number.":
    "كل من لديه بطاقة ولاء هنا، الأحدث أولاً. ابحث بجزء من اسم أو بريد إلكتروني، أو برقم جوال كامل.",
  "A member who joined before the privacy notice changed shows only their name: they were told the café does not see their number or email.":
    "العضو الذي انضم قبل تغيير إشعار الخصوصية يظهر باسمه فقط: فقد قيل له إن المقهى لا يرى رقمه ولا بريده الإلكتروني.",
  "Search members": "البحث في الأعضاء",
  "Part of a name or email, or a full mobile number such as 70 123 456.": "جزء من اسم أو بريد إلكتروني، أو رقم جوال كامل مثل ⁦70 123 456⁩.",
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
  "Members, page {page} of {pages}": "الأعضاء، الصفحة {page} من {pages}",
  "No members yet. Customers who sign up with your café's QR code appear here.": "لا أعضاء بعد. يظهر هنا الزبائن الذين يسجّلون برمز QR الخاص بمقهاك.",
  "No members match this search.": "لا أعضاء يطابقون هذا البحث.",
  Pages: "الصفحات",
  Previous: "السابقة",
  Next: "التالية",
  "Page {page} of {pages}": "الصفحة {page} من {pages}",
} as const;

const FOUND = {
  en: { one: "{n} member.", other: "{n} members." },
  ar: { one: "عضو واحد.", two: "عضوان.", few: "{n} أعضاء.", other: "{n} عضواً." },
};

function Row({ member }: { member: Member }) {
  const t = useT(AR);
  const lang = useLang();
  return (
    // Each cell names its column (`data-label`): below the wide layout a row is a card, its cells labelled lines (styles.css).
    <tr>
      <td data-label={t("Name")}>{member.name === null ? t("No name given") : <bdi>{member.name}</bdi>}</td>
      <td data-label={t("Mobile number")}>{!member.contactShared ? t("Not shared") : member.phone === null ? t("None") : <bdi dir="ltr">{member.phone}</bdi>}</td>
      <td data-label={t("Email")}>{!member.contactShared ? t("Not shared") : member.email === null ? t("None") : <bdi dir="ltr">{member.email}</bdi>}</td>
      <td data-label={t("Stamps")}>{member.stamps}</td>
      <td data-label={t("Joined")}>
        <time dateTime={member.joinedAt}>{dateFormat(lang, { dateStyle: "medium" }).format(new Date(member.joinedAt))}</time>
      </td>
    </tr>
  );
}

/**
 * The café's members with their names, numbers and emails, a page at a time, with a search: the owner's `/members`
 * (`POST /api/members`) and the operator's `/admin/cafes/<id>/members`. Never on the counter: staff see a member only by
 * their card.
 */
export function MembersPage({ endpoint, cafeName, back }: { endpoint: string; cafeName?: string; back?: ReactNode }) {
  const t = useT(AR);
  const lang = useLang();
  const [typed, setTyped] = useState("");
  const form = useRef<HTMLFormElement>(null);
  const [request, setRequest] = useState<{ query: string; page: number }>({ query: "", page: 1 });
  const [state, , retry] = useApiData(endpoint, membersPageSchema, 0, request);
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
        setRequest((current) => ({ ...current, page: to }));
      }
    };
    content = (
      <>
        <p aria-live="polite">{plural(lang, FOUND, total)}</p>
        {items.length === 0 ? (
          <p className="empty">{query === "" ? t("No members yet. Customers who sign up with your café's QR code appear here.") : t("No members match this search.")}</p>
        ) : (
          <div className="table-scroll">
            <table className="members-table">
              <caption>{t("Members, page {page} of {pages}", { page: String(page), pages: String(pages) })}</caption>
              <thead>
                <tr>
                  <th scope="col">{t("Name")}</th>
                  <th scope="col">{t("Mobile number")}</th>
                  <th scope="col">{t("Email")}</th>
                  <th scope="col">{t("Stamps")}</th>
                  <th scope="col">{t("Joined")}</th>
                </tr>
              </thead>
              <tbody>
                {items.map((member) => (
                  <Row key={member.cardId} member={member} />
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
      <h2 id="members-page-title" tabIndex={-1}>
        {cafeName === undefined ? t("Members") : t("Members of {name}", { name: cafeName })}
      </h2>
      <p className="page-intro">
        {t("Everyone with a loyalty card here, newest first. Search with part of a name or email, or with a full mobile number.")}{" "}
        {t("A member who joined before the privacy notice changed shows only their name: they were told the café does not see their number or email.")}
      </p>
      <form
        ref={form}
        role="search"
        className="stack members-search"
        onSubmit={(event) => {
          event.preventDefault();
          setRequest({ query: typed.trim(), page: 1 });
        }}
      >
        <Field
          label={t("Search members")}
          name="query"
          type="text"
          autoComplete="off"
          value={typed}
          onChange={setTyped}
          hint={t("Part of a name or email, or a full mobile number such as 70 123 456.")}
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
      {content}
    </section>
  );
}
