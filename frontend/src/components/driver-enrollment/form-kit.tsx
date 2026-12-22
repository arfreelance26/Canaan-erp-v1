import { createContext, useContext, type ReactNode } from "react";
import type { IdCardCompany } from "@/lib/api";
import s from "./EnrollmentForm.module.css";

/** The building blocks of the printed enrollment forms (Driver Enrollment,
 *  Staff Enrollment): the language switch (English, Tamil or both), labels
 *  over writing lines, letter boxes, tick boxes, numbered sections, the
 *  letterhead, running header and footer. One look for every form. */

export const COMPANY_NAME = "CANAAN GLOBAL INTERNATIONAL";

/** "en": English only. "ta": Tamil only. "bi": English with its Tamil. */
export type EnrollmentLang = "en" | "ta" | "bi";
export const LangContext = createContext<EnrollmentLang>("bi");
export const useLang = () => useContext(LangContext);

/** English and its Tamil ("" when the English stays, e.g. LMV). */
export type Bi = readonly [en: string, ta: string];
/** A tick item; "blank" adds a line to write on ("Other: ______"). */
export type Item = Bi | readonly [en: string, ta: string, blank: "blank"];

/** The languages the Canaan Captain app is in. */
export const LANGUAGES: Bi[] = [
  ["Tamil", "தமிழ்"], ["English", "ஆங்கிலம்"], ["Hindi", "இந்தி"],
  ["Telugu", "தெலுங்கு"], ["Kannada", "கன்னடம்"], ["Malayalam", "மலையாளம்"],
];
export const YES_NO: Bi[] = [["Yes", "ஆம்"], ["No", "இல்லை"]];
export const NO_YES: Bi[] = [["No", "இல்லை"], ["Yes", "ஆம்"]];
export const IF_ANY: Bi = ["if any", "இருந்தால்"];

export const cols = (n: number | string) => ({ gridTemplateColumns: typeof n === "number" ? `repeat(${n}, minmax(0, 1fr))` : n });

/** Tamil beside English sits in gold brackets ("Full name (முழு பெயர்)");
 *  Tamil alone doesn't. `bracket` keeps them even then (beside fixed English). */
export function Ta({ children, className, bracket }: { children: ReactNode; className?: string; bracket?: boolean }) {
  const lang = useLang();
  if (lang === "en") return null;
  return <span className={`${s.ta} ${lang === "bi" || bracket ? s.bk : ""} ${className ?? ""}`}>{children}</span>;
}

/** A short text in the chosen language: "en", "ta", or "en (ta)". */
export function Pair({ t, taClass }: { t: Bi; taClass?: string }) {
  const lang = useLang();
  // A word that's the same in both (Tally, MS Excel) is written once.
  if (lang === "en" || !t[1] || t[1] === t[0]) return <>{t[0]}</>;
  if (lang === "ta") return <span className={`${s.ta} ${taClass ?? ""}`}>{t[1]}</span>;
  return <>{t[0]} <Ta className={taClass}>{t[1]}</Ta></>;
}

/** Longer text: the English, the Tamil, or both (each its own block). */
export function Both({ en, ta }: { en: ReactNode; ta: ReactNode }) {
  const lang = useLang();
  return <>{lang !== "ta" && en}{lang !== "en" && ta}</>;
}

/** "Full name (முழு பெயர்) (as on Aadhaar / ஆதாரில் உள்ளபடி)". */
export function Label({ t, note }: { t: Bi; note?: Bi }) {
  const lang = useLang();
  return (
    <div className={s.label}>
      <Pair t={t} />
      {note && (
        <em> ({lang === "ta" ? <span className={s.ta}>{note[1]}</span> : lang === "en" ? note[0] : <>{note[0]} / <span className={s.ta}>{note[1]}</span></>})</em>
      )}
    </div>
  );
}

export function F({ t, note, lines = 1, span }: { t: Bi; note?: Bi; lines?: 1 | 2; span?: number }) {
  return (
    <div className={s.field} style={span ? { gridColumn: `span ${span}` } : undefined}>
      <Label t={t} note={note} />
      <div className={lines === 2 ? s.write2 : s.write} />
    </div>
  );
}

/** One box per character; groups of boxes with a small gap between. */
export function Boxes({ t, groups, note }: { t: Bi; groups: number[]; note?: Bi }) {
  return (
    <div className={s.field}>
      <Label t={t} note={note} />
      <div className={s.boxes}>
        {groups.map((n, g) => (
          <span key={g} style={{ display: "contents" }}>
            {g > 0 && <span className={s.boxGap} />}
            {Array.from({ length: n }, (_, i) => <span key={i} className={s.box} />)}
          </span>
        ))}
      </div>
    </div>
  );
}

export function TickItems({ items }: { items: readonly Item[] }) {
  return (
    <div className={s.ticks}>
      {items.map((it) => <span key={it[0]} className={s.tick}><Pair t={[it[0], it[1]]} />{it[2] === "blank" && ": ______"}</span>)}
    </div>
  );
}

export function Ticks({ t, items, note }: { t: Bi; items: readonly Item[]; note?: Bi }) {
  return (
    <div className={s.field}>
      <Label t={t} note={note} />
      <TickItems items={items} />
    </div>
  );
}

/** The six languages in one tidy row (both languages: English over Tamil). */
export function LanguageTicks({ t, note }: { t: Bi; note?: Bi }) {
  const lang = useLang();
  return (
    <div className={s.field}>
      <Label t={t} note={note} />
      <div className={s.langRow}>
        {LANGUAGES.map(([en, ta]) => (
          <span key={en} className={s.langTick}>
            {lang === "bi" ? <span>{en}<br /><Ta>{ta}</Ta></span> : <Pair t={[en, ta]} />}
          </span>
        ))}
      </div>
    </div>
  );
}

export function Section({ n, t, note, children }: { n: number; t: Bi; note?: Bi; children: ReactNode }) {
  const lang = useLang();
  return (
    <section className={s.section}>
      <div className={s.sectionHead}>
        <span className={s.num}>{n}</span>
        <span className={s.sectionTitle}><Pair t={t} taClass={lang === "bi" ? s.sectionTa : undefined} /></span>
        {note ? (
          <span className={s.sectionNote}>
            <Both en={note[0]} ta={<>{lang === "bi" && <br />}<span className={s.ta}>{note[1]}</span></>} />
          </span>
        ) : (
          <span className={s.sectionRule} />
        )}
      </div>
      {children}
    </section>
  );
}

/** A paragraph: the English, its Tamil under it, or one of them. */
export function P({ en, ta, className }: { en: ReactNode; ta: ReactNode; className?: string }) {
  return (
    <div className={`${s.para} ${className ?? ""}`}>
      <Both en={<p>{en}</p>} ta={<p className={s.ta}>{ta}</p>} />
    </div>
  );
}

/** The slim header on pages 2 onwards. */
export function RunningHead({ title, nameLabel }: { title: Bi; nameLabel: Bi }) {
  const lang = useLang();
  return (
    <div className={s.runHead}>
      <img src="/companylogo-card.png" alt="Canaan Global" className={s.runLogo} />
      <span className={s.runTitle}>
        <Both en={title[0]} ta={<span className={`${s.ta} ${lang === "bi" ? s.runTa : ""}`}>{" "}{title[1]}</span>} />
      </span>
      <span className={s.runName}><Pair t={nameLabel} />: ______________________</span>
    </div>
  );
}

export function Footer({ page, total, company }: { page: number; total: number; company: IdCardCompany }) {
  return (
    <div className={s.footer}>
      <span>{COMPANY_NAME} · {company.phone}</span>
      <span><Pair t={[`Page ${page} of ${total}`, `பக்கம் ${page} / ${total}`]} /></span>
    </div>
  );
}

/** Page 1's header: letterhead, the form's title (and anything under it), the
 *  please-write-clearly note, and the passport photo box. */
export function FormHeader({ company, title, under }: { company: IdCardCompany; title: Bi; under?: ReactNode }) {
  const lang = useLang();
  return (
    <div className={s.header}>
      <div className={s.brand}>
        <div className={s.logoRow}>
          <img src="/companylogo-card.png" alt="Canaan Global" className={s.logo} />
          <div>
            <div className={s.company}>{COMPANY_NAME}</div>
            <div className={s.companyLine}>{company.address}</div>
            <div className={s.companyLine}>{company.phone} · {company.email}</div>
          </div>
        </div>
        <Both
          en={<div className={s.title}>{title[0]}</div>}
          ta={<div className={`${s.ta} ${lang === "ta" ? s.titleTaOnly : s.titleTa}`}>{title[1]}</div>}
        />
        <div className={s.titleRule} />
        {under}
        <P
          className={s.intro}
          en="Please write clearly, in English CAPITAL letters. Ask the office if any part is not clear: we will read it out and explain it in your language."
          ta="விவரங்களை ஆங்கிலத்தில், பெரிய எழுத்துகளில் (CAPITAL) தெளிவாக எழுதவும். ஏதேனும் பகுதி புரியவில்லை என்றால் அலுவலகத்தில் கேளுங்கள்: உங்கள் மொழியில் படித்து விளக்குவோம்."
        />
      </div>
      <div className={s.photoBox}>
        <Both en={<strong>Paste photo</strong>} ta={<strong className={s.ta}>புகைப்படம் ஒட்டவும்</strong>} />
        <Both en={<span>Recent passport photo,<br />35 × 45 mm</span>} ta={<span className={s.ta}>சமீபத்திய பாஸ்போர்ட் அளவு புகைப்படம்{lang === "ta" && <><br />35 × 45 mm</>}</span>} />
      </div>
    </div>
  );
}

/** A tinted card with an icon heading (the app / ERP pages). */
export function InfoCard({ icon, t, wide, children }: { icon: ReactNode; t: Bi; wide?: boolean; children: ReactNode }) {
  return (
    <div className={`${s.appItem} ${wide ? s.appWide : ""}`}>
      <div className={s.appItemHead}>{icon}<Pair t={t} /></div>
      {children}
    </div>
  );
}

/** A page with its language: wraps a page so everything in it reads `lang`. */
export type PageProps = { company: IdCardCompany; lang: EnrollmentLang };
export function InLang({ lang, children }: { lang: EnrollmentLang; children: ReactNode }) {
  return <LangContext.Provider value={lang}>{children}</LangContext.Provider>;
}

/** Aadhaar, PAN, PF (for Form 11), ESI and the nominee: the same on every form. */
export function IdentitySection({ n }: { n: number }) {
  return (
    <Section n={n} t={["Identity and Statutory Details", "அடையாள மற்றும் சட்டப்பூர்வ விவரங்கள்"]}>
      <div className={s.row} style={cols(2)}>
        <Boxes t={["Aadhaar number", "ஆதார் எண்"]} groups={[4, 4, 4]} />
        <Boxes t={["PAN", "பான் எண்"]} note={IF_ANY} groups={[10]} />
      </div>
      <div className={s.row} style={cols("0.9fr 1.1fr")}>
        <Ticks t={["Were you in PF (EPF) before?", "முன்பு PF உறுப்பினராக இருந்தீர்களா?"]} note={["for Form 11", "படிவம் 11-க்கு"]} items={NO_YES} />
        <Boxes t={["If yes, UAN", "ஆம் என்றால், UAN எண்"]} groups={[12]} />
      </div>
      <div className={s.row} style={cols("1fr 1.2fr 0.8fr")}>
        <F t={["ESI number", "ESI எண்"]} note={IF_ANY} />
        <F t={["Nominee for PF / ESI", "PF / ESI நியமனதாரர்"]} />
        <F t={["Relationship", "உறவு"]} />
      </div>
    </Section>
  );
}

/** The bank account pay goes into (the note says what is paid). */
export function BankSection({ n, note }: { n: number; note: Bi }) {
  return (
    <Section n={n} t={["Bank Details", "வங்கி விவரங்கள்"]} note={note}>
      <div className={s.row} style={cols(1)}>
        <F t={["Account holder's name", "கணக்கு வைத்திருப்பவர் பெயர்"]} note={["must be your own account", "உங்கள் சொந்தக் கணக்காக இருக்க வேண்டும்"]} />
      </div>
      <div className={s.row} style={cols(2)}>
        <F t={["Bank", "வங்கி"]} />
        <F t={["Branch", "கிளை"]} />
      </div>
      <div className={s.row} style={cols("1.6fr 1fr")}>
        <F t={["Account number", "கணக்கு எண்"]} />
        <Boxes t={["IFSC", "IFSC குறியீடு"]} groups={[4, 1, 6]} />
      </div>
    </Section>
  );
}
