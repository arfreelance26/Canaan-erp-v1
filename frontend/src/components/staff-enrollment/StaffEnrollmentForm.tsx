import { RiBriefcase4Line as Briefcase, RiEditBoxLine as Edit, RiShieldKeyholeLine as Shield, RiComputerLine as Computer, RiHistoryLine as History, RiCalendarCheckLine as Calendar, RiMic2Line as Mic, RiLock2Line as Lock } from "@remixicon/react";
import type { ReactNode } from "react";
import type { IdCardCompany } from "@/lib/api";
import s from "@/components/driver-enrollment/EnrollmentForm.module.css";
import {
  BankSection, Both, F, Footer as KitFooter, FormHeader, IF_ANY, IdentitySection, InfoCard, InLang, LanguageTicks, P, Pair,
  RunningHead as KitRunningHead, Section, TickItems, Ticks, cols, useLang, type Bi, type EnrollmentLang, type PageProps,
} from "@/components/driver-enrollment/form-kit";
import type { StaffRole } from "./staff-roles";

/** Staff Enrollment: the printed A4 form a new office or yard staff member
 *  fills when joining (2026-12-22), one per role, in English, Tamil or both.
 *  Four pages: who they are, education and experience (with the role's
 *  skills); languages, IDs and bank; their role in Canaan ERP and what the
 *  ERP keeps about their work; then the declaration and the office's part.
 *
 *  Page 3 says what the ERP really does (checked 2026-12-22): one device per
 *  staff account (Admin two: security.py STAFF/ADMIN_DEVICE_LIMIT); login,
 *  active and idle time, pages and changes recorded (Staff Activity, Edit
 *  History); attendance keeps only the time, no camera or location; the
 *  microphone only for a Chat voice message. Change it if that changes. */

const TITLE: Bi = ["Staff Enrollment Form", "ஊழியர் சேர்க்கை படிவம்"];

/** page / total: the footer's "Page 2 of 4" (Bilingual has a 5th page). */
type RoleProps = { company: IdCardCompany; role: StaffRole; page: number; total: number };

function RunningHead({ role }: { role: StaffRole }) {
  return <KitRunningHead title={[`${TITLE[0]} · ${role.name[0]}`.toUpperCase(), `${TITLE[1]} · ${role.name[1]}`]} nameLabel={["Name", "பெயர்"]} />;
}
const Footer = ({ page, total, company }: { page: number; total: number; company: IdCardCompany }) => <KitFooter page={page} total={total} company={company} />;

/** "Role: Accounts (பணி: கணக்குப் பிரிவு)" under the title. */
function RoleLine({ role }: { role: StaffRole }) {
  return (
    <div className={s.roleLine}>
      <span><Pair t={["Role", "பணி"]} />:</span> <strong><Pair t={role.name} /></strong>
    </div>
  );
}

function Page1({ company, role, page, total }: RoleProps) {
  return (
    <div className={s.page}>
      <FormHeader company={company} title={TITLE} under={<RoleLine role={role} />} />
      <div className={s.body}>
        <Section n={1} t={["Personal Details", "தனிப்பட்ட விவரங்கள்"]}>
          <div className={s.row} style={cols(1)}>
            <F t={["Full name", "முழு பெயர்"]} note={["as on Aadhaar", "ஆதாரில் உள்ளபடி"]} />
          </div>
          <div className={s.row} style={cols("1.4fr 1fr")}>
            <F t={["Father's / Husband's name", "தந்தை / கணவர் பெயர்"]} />
            <F t={["Name you like to be called", "அழைக்க விரும்பும் பெயர்"]} />
          </div>
          <div className={s.row} style={cols("1fr 0.8fr 1.4fr")}>
            <F t={["Date of birth", "பிறந்த தேதி"]} />
            <F t={["Blood group", "இரத்த வகை"]} />
            <Ticks t={["Marital status", "திருமண நிலை"]} items={[["Single", "திருமணமாகாதவர்"], ["Married", "திருமணமானவர்"]]} />
          </div>
          <div className={s.row} style={cols(3)}>
            <F t={["Mobile number", "கைபேசி எண்"]} />
            <F t={["Other mobile number", "வேறு கைபேசி எண்"]} note={IF_ANY} />
            <F t={["Email", "மின்னஞ்சல்"]} note={IF_ANY} />
          </div>
          <div className={s.row} style={cols(1)}>
            <F t={["Permanent address", "நிரந்தர முகவரி"]} note={["with PIN code", "பின்கோடுடன்"]} lines={2} />
          </div>
          <div className={s.row} style={cols(1)}>
            <F t={["Present address", "தற்போதைய முகவரி"]} note={["leave blank if same as permanent", "நிரந்தர முகவரியே என்றால் காலியாக விடவும்"]} />
          </div>
        </Section>

        <Section n={2} t={["Emergency Contact", "அவசரத் தொடர்பு"]} note={["Whom we call if something happens to you", "உங்களுக்கு ஏதேனும் நேர்ந்தால் நாங்கள் அழைக்க வேண்டியவர்"]}>
          <div className={s.row} style={cols("1.5fr 1fr 1.2fr")}>
            <F t={["Name", "பெயர்"]} />
            <F t={["Relationship", "உறவு"]} />
            <F t={["Mobile number", "கைபேசி எண்"]} />
          </div>
        </Section>

        <Section n={3} t={["Education and Experience", "கல்வி மற்றும் அனுபவம்"]}>
          <div className={s.row} style={cols("1.6fr 1fr")}>
            <F t={["Highest qualification", "உயர் கல்வித் தகுதி"]} />
            <F t={["Year passed", "தேர்ச்சி ஆண்டு"]} />
          </div>
          <div className={s.row} style={cols("1.5fr 1fr 0.8fr")}>
            <F t={["Last employer", "கடைசியாக பணியாற்றிய நிறுவனம்"]} note={["name and place", "பெயர், ஊர்"]} />
            <F t={["Your job there", "அங்கு உங்கள் பணி"]} />
            <F t={["Years worked", "பணி ஆண்டுகள்"]} />
          </div>
          <Ticks t={["For this role, I know", "இந்தப் பணிக்கு எனக்குத் தெரிந்தவை"]} items={role.skills} />
        </Section>
      </div>
      <Footer page={page} total={total} company={company} />
    </div>
  );
}

function Page2({ company, role, page, total }: RoleProps) {
  return (
    <div className={s.page}>
      <RunningHead role={role} />
      <div className={s.body}>
        <Section n={4} t={["Languages", "மொழிகள்"]}>
          <LanguageTicks t={["I can speak", "நான் பேசும் மொழிகள்"]} />
          <LanguageTicks t={["I can read and write", "நான் படிக்கவும் எழுதவும் தெரிந்த மொழிகள்"]} />
        </Section>
        <IdentitySection n={5} />
        <BankSection n={6} note={["Your salary is paid into this account", "உங்கள் சம்பளம் இந்தக் கணக்கில் செலுத்தப்படும்"]} />
      </div>
      <Footer page={page} total={total} company={company} />
    </div>
  );
}

/** A bulleted list, each item in the chosen language(s). */
function Bullets({ items }: { items: Bi[] }) {
  const lang = useLang();
  return (
    <ul className={s.bullets}>
      {items.map(([en, ta]) => (
        <li key={en}><Both en={en} ta={<>{lang === "bi" && <br />}<span className={s.ta}>{ta}</span></>} /></li>
      ))}
    </ul>
  );
}

/** Section 7: the role's work in the ERP. */
function RoleSection({ role }: { role: StaffRole }) {
  const changes: Bi = role.general
    ? ["Once you have an ERP account: editing or deleting a saved record goes to Admin for approval first.", "ERP கணக்கு கிடைத்த பின்: சேமித்த பதிவைத் திருத்துவது அல்லது நீக்குவது முதலில் Admin ஒப்புதலுக்குச் செல்லும்."]
    : role.admin
    ? ["Your changes apply straight away, and each one is recorded with your name.", "உங்கள் மாற்றங்கள் உடனே நடைமுறைக்கு வரும்; ஒவ்வொன்றும் உங்கள் பெயருடன் பதிவாகும்."]
    : ["Editing or deleting a saved record goes to Admin for approval first. You can follow your requests in My Requests.", "சேமித்த பதிவைத் திருத்துவது அல்லது நீக்குவது முதலில் Admin ஒப்புதலுக்குச் செல்லும். உங்கள் கோரிக்கைகளை My Requests-இல் பார்க்கலாம்."];
  return (
        <Section n={7} t={role.general ? ["Your Work at Canaan", "Canaan நிறுவனத்தில் உங்கள் பணி"] : ["Your Role in Canaan ERP", "Canaan ERP-இல் உங்கள் பணி"]}>
          {role.general ? (
            <P
              className={s.lead}
              en="You are joining for work the management gives you; your role in Canaan ERP is not decided yet. Here is what applies now, and what applies if you get an ERP account later. Please read it, or ask us to read it to you, before you sign."
              ta="நிர்வாகம் வழங்கும் பணிக்காக நீங்கள் சேர்கிறீர்கள்; Canaan ERP-இல் உங்கள் பணிப் பொறுப்பு இன்னும் முடிவாகவில்லை. இப்போது பொருந்துவதும், பின்னர் ERP கணக்கு கிடைத்தால் பொருந்துவதும் இங்கே உள்ளன. கையெழுத்திடும் முன் படியுங்கள், அல்லது எங்களைப் படித்துக் காட்டச் சொல்லுங்கள்."
            />
          ) : (
          <P
            className={s.lead}
            en={<>As <strong>{role.name[0]}</strong>, you will use Canaan ERP, the company&apos;s software, every working day. Here is your work in it, and what it keeps about your work. Please read it, or ask us to read it to you, before you sign.</>}
            ta={<><strong>{role.name[1]}</strong> என்ற முறையில், நிறுவனத்தின் மென்பொருளான Canaan ERP-ஐ ஒவ்வொரு வேலை நாளும் பயன்படுத்துவீர்கள். அதில் உங்கள் பணி என்ன, உங்கள் பணி பற்றி அது எதைப் பதிவு செய்கிறது என்பது இங்கே உள்ளது. கையெழுத்திடும் முன் படியுங்கள், அல்லது எங்களைப் படித்துக் காட்டச் சொல்லுங்கள்.</>}
          />
          )}
          <div className={s.appGrid}>
            <InfoCard wide icon={<Briefcase />} t={["Your work", "உங்கள் பணி"]}>
              <Bullets items={role.work} />
              {role.general && (
                <div style={{ marginTop: "calc(3 * var(--u))" }}>
                  <F t={["Work given to you", "உங்களுக்கு வழங்கப்பட்ட பணி"]} note={["filled by the office", "அலுவலகம் நிரப்பும்"]} lines={2} />
                </div>
              )}
            </InfoCard>
            <InfoCard icon={<Edit />} t={["Changes you make", "நீங்கள் செய்யும் மாற்றங்கள்"]}>
              <P en={changes[0]} ta={changes[1]} />
            </InfoCard>
            <InfoCard icon={<Shield />} t={["Keep it private", "ரகசியம் காத்தல்"]}>
              <P en={role.privacy[0]} ta={role.privacy[1]} />
            </InfoCard>
          </div>
        </Section>
  );
}

/** Section 8: the ERP account and what it records. */
function AccountSection({ role }: { role: StaffRole }) {
  const devices: Bi = role.admin
    ? ["Your account works on up to two devices (for example a computer and a phone): the first ones you log in from.", "உங்கள் கணக்கு இரண்டு சாதனங்கள் வரை இயங்கும் (உதாரணமாக ஒரு கணினி, ஒரு கைபேசி): முதலில் உள்நுழையும் சாதனங்கள்."]
    : ["Your account works on one computer only: the first one you log in from. To use another, ask Admin to reset it.", "உங்கள் கணக்கு ஒரே கணினியில் மட்டுமே இயங்கும்: முதலில் உள்நுழையும் கணினி. வேறு கணினியைப் பயன்படுத்த Admin-இடம் மீட்டமைக்கக் கேளுங்கள்."];
  return (
        <Section
          n={8}
          t={role.general ? ["If You Get a Canaan ERP Account", "Canaan ERP கணக்கு வழங்கப்பட்டால்"] : ["Your Canaan ERP Account", "உங்கள் Canaan ERP கணக்கு"]}
          note={role.general ? ["applies from the day you get one", "கணக்கு கிடைத்த நாள் முதல்"] : undefined}
        >
          <div className={s.appGrid}>
            <InfoCard icon={<Computer />} t={["Login and device", "உள்நுழைவும் சாதனமும்"]}>
              <P en="Your own username and password, for you alone." ta="உங்களுக்கு மட்டுமான தனி பயனர் பெயரும் கடவுச்சொல்லும்." />
              <P en={devices[0]} ta={devices[1]} />
            </InfoCard>
            <InfoCard icon={<History />} t={["What the ERP records", "ERP பதிவு செய்வது"]}>
              <P
                en="When you log in and out, how long you are active or idle, the pages you open, and every change you make, with your name. Admin sees this in Staff Activity and Edit History."
                ta="நீங்கள் உள்நுழையும், வெளியேறும் நேரம், எவ்வளவு நேரம் செயலில் அல்லது செயலற்று இருக்கிறீர்கள், நீங்கள் திறக்கும் பக்கங்கள், நீங்கள் செய்யும் ஒவ்வொரு மாற்றமும் உங்கள் பெயருடன் பதிவாகும். இவற்றை Admin, Staff Activity, Edit History-இல் பார்க்கலாம்."
              />
            </InfoCard>
            {role.attendance && (
              <InfoCard icon={<Calendar />} t={["Attendance", "வருகை"]}>
                <P
                  en="Mark your attendance in the ERP each working day; it keeps the time you mark it. It does not use your camera or location."
                  ta="ஒவ்வொரு வேலை நாளும் ERP-இல் உங்கள் வருகையைப் பதிவு செய்யுங்கள்; பதிவு செய்த நேரம் சேமிக்கப்படும். இது உங்கள் கேமராவையோ இருப்பிடத்தையோ பயன்படுத்தாது."
                />
              </InfoCard>
            )}
            <InfoCard icon={<Mic />} t={["Chat and microphone", "அரட்டையும் மைக்ரோஃபோனும்"]}>
              <P
                en="Use Canaan Chat for work. The microphone is used only while you record a voice message."
                ta="வேலைக்கு Canaan Chat-ஐப் பயன்படுத்துங்கள். குரல் செய்தியைப் பதிவு செய்யும்போது மட்டுமே மைக்ரோஃபோன் பயன்படுத்தப்படும்."
              />
            </InfoCard>
            <InfoCard wide={role.attendance} icon={<Lock />} t={["If something goes wrong", "ஏதேனும் தவறு நடந்தால்"]}>
              <P
                en="If you think someone knows your password, tell Admin the same day. When you leave the company, your account is closed and must not be used."
                ta="உங்கள் கடவுச்சொல் வேறொருவருக்குத் தெரியும் என்று நினைத்தால், அன்றே Admin-இடம் தெரிவியுங்கள். நிறுவனத்தை விட்டு விலகும்போது உங்கள் கணக்கு மூடப்படும்; அதைப் பயன்படுத்தக் கூடாது."
              />
            </InfoCard>
          </div>
        </Section>
  );
}

/** Page 3: the role and the account (English or Tamil: they fit one page). */
function Page3({ company, role, page, total }: RoleProps) {
  return (
    <div className={s.page}>
      <RunningHead role={role} />
      <div className={s.body}>
        <RoleSection role={role} />
        <AccountSection role={role} />
      </div>
      <Footer page={page} total={total} company={company} />
    </div>
  );
}

/** Bilingual: the role and the account each get their own page. */
function RolePage({ company, role, page, total }: RoleProps) {
  return (
    <div className={s.page}>
      <RunningHead role={role} />
      <div className={s.body}><RoleSection role={role} /></div>
      <Footer page={page} total={total} company={company} />
    </div>
  );
}
function AccountPage({ company, role, page, total }: RoleProps) {
  return (
    <div className={s.page}>
      <RunningHead role={role} />
      <div className={s.body}><AccountSection role={role} /></div>
      <Footer page={page} total={total} company={company} />
    </div>
  );
}

const DECLARATIONS: Bi[] = [
  ["The details I have given in this form are true. I know that false details can end my job.",
    "இந்தப் படிவத்தில் நான் கொடுத்த விவரங்கள் உண்மையானவை. தவறான விவரங்கள் என் வேலையை இழக்கச் செய்யலாம் என்பதை அறிவேன்."],
  ["I agree that the company may check my documents and my previous employment.",
    "என் ஆவணங்களையும் முந்தைய வேலையையும் நிறுவனம் சரிபார்க்க ஒப்புக்கொள்கிறேன்."],
  ["I agree that the company keeps a copy of my Aadhaar only for my employment records.",
    "என் ஆதார் நகலை என் பணிப் பதிவுகளுக்காக மட்டுமே நிறுவனம் வைத்திருக்க ஒப்புக்கொள்கிறேன்."],
  ["I will keep the company's information private, during my job and after it: customers, rates, money, and drivers' and staff's details.",
    "நிறுவனத்தின் தகவல்களை என் பணிக்காலத்திலும் அதற்குப் பின்னரும் ரகசியமாக வைத்திருப்பேன்: வாடிக்கையாளர்கள், கட்டணங்கள், பணம், ஓட்டுநர்கள் மற்றும் ஊழியர்களின் விவரங்கள்."],
  ["I will use only my own login, and never share it.",
    "என் சொந்த உள்நுழைவை மட்டுமே பயன்படுத்துவேன்; அதை ஒருபோதும் பகிர மாட்டேன்."],
  ["I have read, or had read to me, the parts of this form about my role and my Canaan ERP account (sections 7 and 8), and I agree that the ERP records my work as written there.",
    "இந்தப் படிவத்தில் என் பணி, என் Canaan ERP கணக்கு பற்றிய பகுதிகளை (பிரிவுகள் 7, 8) நான் படித்தேன் அல்லது எனக்குப் படித்துக் காட்டப்பட்டது. அதில் எழுதியுள்ளபடி ERP என் பணியைப் பதிவு செய்வதை ஒப்புக்கொள்கிறேன்."],
];

/** General: the last promise covers an ERP account given later. */
const GENERAL_DECLARATIONS: Bi[] = [
  ...DECLARATIONS.slice(0, -1),
  ["I have read, or had read to me, sections 7 and 8 of this form. If I am given a Canaan ERP account, I agree that the ERP records my work as written there.",
    "இந்தப் படிவத்தின் பிரிவுகள் 7, 8-ஐ நான் படித்தேன் அல்லது எனக்குப் படித்துக் காட்டப்பட்டது. எனக்கு Canaan ERP கணக்கு வழங்கப்பட்டால், அதில் எழுதியுள்ளபடி ERP என் பணியைப் பதிவு செய்வதை ஒப்புக்கொள்கிறேன்."],
];

function Page4({ company, role, page, total }: RoleProps) {
  return (
    <div className={s.page}>
      <RunningHead role={role} />
      <div className={s.body}>
        <Section n={9} t={["Declaration", "உறுதிமொழி"]}>
          <div className={s.consents}>
            {(role.general ? GENERAL_DECLARATIONS : DECLARATIONS).map(([en, ta]) => (
              <div key={en} className={s.consent}><P en={en} ta={ta} /></div>
            ))}
          </div>
          <div className={s.row} style={{ ...cols("1.3fr 1fr 1fr"), marginTop: "calc(6 * var(--u))" }}>
            <F t={["Signature", "கையொப்பம்"]} />
            <F t={["Date", "தேதி"]} />
            <F t={["Place", "இடம்"]} />
          </div>
        </Section>

        {/* The office's part: English (the office fills it). */}
        <OfficeUse role={role} />
      </div>
      <Footer page={page} total={total} company={company} />
    </div>
  );
}

function OfficeUse({ role }: { role: StaffRole }) {
  return (
    <div className={s.office}>
      <div className={s.officeHead}>For Office Use Only <OfficeTa /></div>
      <div className={s.field}>
        <div className={s.label}>Documents received</div>
        <TickItems
          items={[
            "Aadhaar card copy", "PAN card copy", "Bank passbook or cancelled cheque", "2 passport photos",
            "Education certificates", "Last employer's relieving letter", "Address proof (if different)",
          ].map((d) => [d, ""] as const)}
        />
      </div>
      <div className={s.row} style={cols(3)}>
        <F t={["Staff ID allotted (STF-…)", ""]} />
        <F t={["Date of joining", ""]} />
        <F t={["Branch", ""]} />
      </div>
      <div className={s.row} style={cols(3)}>
        <F t={["Department", ""]} />
        <F t={["Designation", ""]} />
        <div className={s.field}>
          <div className={s.label}>{role.erpRole ? "Role in the ERP" : "Role in the ERP (when given)"}</div>
          <div className={`${s.write} ${s.prefilled}`}>{role.erpRole}</div>
        </div>
      </div>
      <div className={s.row} style={cols(3)}>
        <F t={["ERP username issued", ""]} />
        <Ticks t={["Device registered", ""]} items={[["Yes", ""], ["No", ""]]} />
        <Ticks t={["Agreement signed", ""]} items={[["Yes", ""], ["No", ""]]} />
      </div>
      <div className={s.row} style={cols(3)}>
        <F t={["Entered in the ERP by", ""]} />
        <F t={["Approved by (name)", ""]} />
        <F t={["Signature", ""]} />
      </div>
    </div>
  );
}

/** The office heading's Tamil stays (in brackets) unless the form is English only. */
function OfficeTa() {
  const lang = useLang();
  if (lang === "en") return null;
  return <span className={`${s.ta} ${s.bk} ${s.officeTa}`}>அலுவலக பயன்பாட்டிற்கு மட்டும்</span>;
}

type StaffPageProps = PageProps & { role: StaffRole };

/** The form's pages: four, or five in Bilingual, where the text is twice as
 *  long, so the role (section 7) and the account (8) get a page each.
 *  Built once, so React keeps the same pages between redraws. */
const build = (pages: ((p: RoleProps) => ReactNode)[]) =>
  pages.map((Page, i) =>
    function StaffEnrollmentPage({ company, lang, role }: StaffPageProps) {
      return <InLang lang={lang}><Page company={company} role={role} page={i + 1} total={pages.length} /></InLang>;
    });
const FOUR_PAGES = build([Page1, Page2, Page3, Page4]);
const BILINGUAL_PAGES = build([Page1, Page2, RolePage, AccountPage, Page4]);
export const staffFormPages = (lang: EnrollmentLang) => (lang === "bi" ? BILINGUAL_PAGES : FOUR_PAGES);
