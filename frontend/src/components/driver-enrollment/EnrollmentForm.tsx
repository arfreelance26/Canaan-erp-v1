import { RiCameraLine as Camera, RiMapPin2Line as Pin, RiWifiLine as Wifi, RiLock2Line as Lock, RiEyeLine as Eye, RiSmartphoneLine as Phone } from "@remixicon/react";
import type { IdCardCompany } from "@/lib/api";
import s from "./EnrollmentForm.module.css";
import {
  BankSection, Both, Boxes, F, Footer as KitFooter, IdentitySection, FormHeader, IF_ANY, InfoCard as AppItem, InLang, Label, LanguageTicks, NO_YES, P, Pair, Ta, TickItems,
  RunningHead as KitRunningHead, Section, Ticks, YES_NO, cols, useLang, type Bi, type PageProps,
} from "./form-kit";
export type { EnrollmentLang } from "./form-kit";

/** Driver Enrollment: a printed A4 form the driver fills by hand when joining,
 *  in English, Tamil, or both (2026-12-22: the page's language switch). Four
 *  pages: who he is and his licence; languages, experience, IDs and bank;
 *  what the Canaan Captain app asks of his phone; then the declaration he
 *  signs and the office's part (its fields stay English: the office fills it).
 *
 *  The app page says exactly what the app does today (checked 2026-12-22):
 *  camera only when he taps (odometer, pump and bill photos; the attendance
 *  selfie), never the gallery; location read once when attendance is marked,
 *  never in the background or during trips; internet to send it all. If the
 *  app starts using something new, change that page too, in both languages. */

export const ENROLLMENT_PAGES = 4;
const TITLE: Bi = ["Driver Enrollment Form", "ஓட்டுநர் சேர்க்கை படிவம்"];
const RunningHead = () => <KitRunningHead title={[TITLE[0].toUpperCase(), TITLE[1]]} nameLabel={["Driver's name", "ஓட்டுநர் பெயர்"]} />;
const Footer = ({ page, company }: { page: number; company: IdCardCompany }) => <KitFooter page={page} total={ENROLLMENT_PAGES} company={company} />;

function Page1({ company }: { company: IdCardCompany }) {
  const lang = useLang();
  return (
    <div className={s.page}>
      <FormHeader company={company} title={TITLE} />

      <div className={s.body}>
        <Section n={1} t={["Personal Details", "தனிப்பட்ட விவரங்கள்"]}>
          <div className={s.row} style={cols(1)}>
            <F t={["Full name", "முழு பெயர்"]} note={["as on Aadhaar", "ஆதாரில் உள்ளபடி"]} />
          </div>
          <div className={s.row} style={cols(1)}>
            <F t={["Father's / Husband's name", "தந்தை / கணவர் பெயர்"]} />
          </div>
          <div className={s.row} style={cols("1fr 0.8fr 1.4fr")}>
            <F t={["Date of birth", "பிறந்த தேதி"]} />
            <F t={["Blood group", "இரத்த வகை"]} />
            <Ticks t={["Marital status", "திருமண நிலை"]} items={[["Single", "திருமணமாகாதவர்"], ["Married", "திருமணமானவர்"]]} />
          </div>
          <div className={s.row} style={cols(2)}>
            <F t={["Mobile number", "கைபேசி எண்"]} note={["for the app", "செயலிக்கு"]} />
            <F t={["Other mobile number", "வேறு கைபேசி எண்"]} note={IF_ANY} />
          </div>
          <div className={s.row} style={cols(1)}>
            <F t={["Permanent address", "நிரந்தர முகவரி"]} note={["with PIN code", "பின்கோடுடன்"]} lines={2} />
          </div>
          <div className={s.row} style={cols(1)}>
            <F t={["Present address", "தற்போதைய முகவரி"]} note={["leave blank if same as permanent", "நிரந்தர முகவரியே என்றால் காலியாக விடவும்"]} lines={2} />
          </div>
        </Section>

        <Section n={2} t={["Emergency Contact", "அவசரத் தொடர்பு"]} note={["Whom we call if something happens to you", "உங்களுக்கு ஏதேனும் நேர்ந்தால் நாங்கள் அழைக்க வேண்டியவர்"]}>
          <div className={s.row} style={cols("1.5fr 1fr 1.2fr")}>
            <F t={["Name", "பெயர்"]} />
            <F t={["Relationship", "உறவு"]} />
            <F t={["Mobile number", "கைபேசி எண்"]} />
          </div>
        </Section>

        <Section n={3} t={["Driving Licence", "ஓட்டுநர் உரிமம்"]}>
          <div className={s.row} style={cols("1.4fr 1fr")}>
            <F t={["Licence number", "உரிம எண்"]} />
            <F t={["Valid till", "செல்லுபடி தேதி"]} note={["transport", "போக்குவரத்து"]} />
          </div>
          <div className={s.row} style={cols(2)}>
            <F t={["Issued by (RTO)", "வழங்கிய அலுவலகம்"]} />
            <F t={["Badge number", "பேட்ஜ் எண்"]} note={IF_ANY} />
          </div>
          <div className={s.row} style={cols("1.5fr 1fr")}>
            <Ticks t={["Vehicle classes on the licence", "உரிமத்தில் உள்ள வாகன வகைகள்"]} items={[["LMV", ""], ["HGMV / HMV", ""], ["Trailer", "டிரெய்லர்"], ["Other", "மற்றவை", "blank"]]} />
            <Ticks t={["Hazardous goods endorsement", "அபாயகரமான பொருட்கள் ஒப்புதல்"]} items={YES_NO} />
          </div>
        </Section>
      </div>
      <Footer page={1} company={company} />
    </div>
  );
}

function Page2({ company }: { company: IdCardCompany }) {
  return (
    <div className={s.page}>
      <RunningHead />
      <div className={s.body}>
        <Section n={4} t={["Languages", "மொழிகள்"]}>
          <LanguageTicks t={["I can speak", "நான் பேசும் மொழிகள்"]} />
          <LanguageTicks t={["I can read", "நான் படிக்கும் மொழிகள்"]} />
          <LanguageTicks t={["Language I want in the Canaan Captain app", "Canaan Captain செயலியில் வேண்டிய மொழி"]} note={["tick one", "ஒன்றை மட்டும் குறிக்கவும்"]} />
        </Section>

        <Section n={5} t={["Driving Experience", "ஓட்டுநர் அனுபவம்"]}>
          <div className={s.row} style={cols(2)}>
            <F t={["Years driving heavy vehicles", "கனரக வாகனம் ஓட்டிய ஆண்டுகள்"]} />
            <F t={["Years driving container trailers", "கண்டெய்னர் டிரெய்லர் ஓட்டிய ஆண்டுகள்"]} />
          </div>
          <div className={s.row} style={cols("1.5fr 1fr")}>
            <F t={["Last employer", "கடைசியாக பணியாற்றிய நிறுவனம்"]} note={["name and place", "பெயர், ஊர்"]} />
            <F t={["Their phone number", "அவர்களின் தொலைபேசி எண்"]} />
          </div>
          <div className={s.row} style={cols("1fr 1fr")}>
            <Ticks t={["Any accident or police case in the last 3 years?", "கடந்த 3 ஆண்டுகளில் விபத்து அல்லது காவல் வழக்கு உண்டா?"]} items={NO_YES} />
            <F t={["If yes, what happened", "ஆம் என்றால், என்ன நடந்தது"]} />
          </div>
        </Section>

        <IdentitySection n={6} />

        <BankSection n={7} note={["Salary and batta are paid into this account", "சம்பளமும் பேட்டாவும் இந்தக் கணக்கில் செலுத்தப்படும்"]} />
      </div>
      <Footer page={2} company={company} />
    </div>
  );
}

function Page3({ company }: { company: IdCardCompany }) {
  const lang = useLang();
  const no = (en: string) => <span className={s.not}>{en}</span>;
  return (
    <div className={s.page}>
      <RunningHead />
      <div className={s.body}>
        <Section n={8} t={["The Canaan Captain App", "Canaan Captain செயலி"]}>
          <P
            className={s.lead}
            en="You will use the Canaan Captain app on your phone for trips, expenses, fuel and attendance. Here is what it asks of your phone, and why. Please read it, or ask us to read it to you, before you sign."
            ta="பயணங்கள், செலவுகள், எரிபொருள், வருகைப் பதிவு ஆகியவற்றுக்கு உங்கள் கைபேசியில் Canaan Captain செயலியைப் பயன்படுத்துவீர்கள். அது உங்கள் கைபேசியில் எதைக் கேட்கிறது, ஏன் என்பது இங்கே உள்ளது. கையெழுத்திடும் முன் படியுங்கள், அல்லது எங்களைப் படித்துக் காட்டச் சொல்லுங்கள்."
          />
          <div className={s.appGrid}>
            <AppItem wide icon={<Phone />} t={["The phone you need", "தேவையான கைபேசி"]}>
              <P
                en="An Android smartphone with a working camera, GPS (Location) and mobile data. The app is free."
                ta="நன்றாக வேலை செய்யும் கேமரா, GPS (இருப்பிடம்), மொபைல் டேட்டா உள்ள Android கைபேசி. செயலி இலவசம்."
              />
            </AppItem>
            <AppItem icon={<Camera />} t={["Camera", "கேமரா"]}>
              <ul className={s.bullets}>
                {([
                  ["Photo of the odometer when you start or close a trip.", "பயணத்தைத் தொடங்கும்போதும் முடிக்கும்போதும் ஓடோமீட்டர் புகைப்படம்."],
                  ["Photos of the odometer, pump and bill when you fill diesel or AdBlue.", "டீசல் அல்லது AdBlue நிரப்பும்போது ஓடோமீட்டர், பம்ப், பில் புகைப்படங்கள்."],
                  ["A selfie when you mark attendance.", "வருகையைப் பதிவு செய்யும்போது ஒரு செல்ஃபி."],
                ] as const).map(([en, ta]) => (
                  <li key={en}><Both en={en} ta={<>{lang === "bi" && <br />}<span className={s.ta}>{ta}</span></>} /></li>
                ))}
              </ul>
              <P
                en={<>The camera opens only when you tap. The app {no("does not")} look at your gallery or other photos.</>}
                ta={<>நீங்கள் தொடும்போது மட்டுமே கேமரா திறக்கும். உங்கள் கேலரியையோ மற்ற புகைப்படங்களையோ செயலி {no("பார்க்காது")}.</>}
              />
            </AppItem>
            <AppItem icon={<Pin />} t={["Location", "இருப்பிடம்"]}>
              <P
                en={<>Read {no("once")}, only at the moment you mark attendance, and sent with your selfie to show where you marked it.</>}
                ta={<>வருகையைப் பதிவு செய்யும் அந்த நேரத்தில் மட்டும் {no("ஒருமுறை")} படிக்கப்பட்டு, எங்கே பதிவு செய்தீர்கள் என்பதைக் காட்ட உங்கள் செல்ஃபியுடன் அனுப்பப்படும்.</>}
              />
              <P
                en={<>The app {no("does not")} follow you during trips or when it is closed.</>}
                ta={<>பயணத்தின்போதோ செயலி மூடியிருக்கும்போதோ செயலி உங்களைப் {no("பின்தொடராது")}.</>}
              />
            </AppItem>
            <AppItem icon={<Wifi />} t={["Internet", "இணையம்"]}>
              <P
                en="To send your trips, expenses, fuel fills and attendance to the office, and to show your own documents and the truck's documents."
                ta="உங்கள் பயணங்கள், செலவுகள், எரிபொருள் நிரப்புதல், வருகை ஆகியவற்றை அலுவலகத்துக்கு அனுப்பவும், உங்கள் ஆவணங்களையும் லாரியின் ஆவணங்களையும் காட்டவும்."
              />
            </AppItem>
            <AppItem icon={<Eye />} t={["What the office sees", "அலுவலகம் பார்ப்பது"]}>
              <P
                en="Only what you send in the app: trips and km readings, expenses with bills, fuel fills with photos, and attendance with the selfie and place. Nothing else on your phone."
                ta="செயலியில் நீங்கள் அனுப்புவது மட்டும்: பயணங்களும் கி.மீ. அளவுகளும், பில்களுடன் செலவுகள், புகைப்படங்களுடன் எரிபொருள் நிரப்புதல், செல்ஃபி மற்றும் இடத்துடன் வருகை. உங்கள் கைபேசியில் உள்ள வேறு எதுவும் இல்லை."
              />
            </AppItem>
            <AppItem wide icon={<Lock />} t={["Your login", "உங்கள் உள்நுழைவு"]}>
              <P
                en="The office gives you your own username and password. Do not share them with anyone. If your phone is lost or changed, tell the office the same day so we can lock the old login. You can turn the camera or location off in your phone's Settings at any time, but then the parts that need them will not work."
                ta="அலுவலகம் உங்களுக்கென தனி பயனர் பெயரும் கடவுச்சொல்லும் தரும். அவற்றை யாருடனும் பகிர வேண்டாம். கைபேசி தொலைந்தாலோ மாற்றினாலோ, பழைய உள்நுழைவை நாங்கள் பூட்ட அன்றே அலுவலகத்துக்குத் தெரிவியுங்கள். கேமரா அல்லது இருப்பிடத்தை உங்கள் கைபேசியின் Settings-இல் எப்போது வேண்டுமானாலும் அணைக்கலாம்; ஆனால் அவை தேவைப்படும் பகுதிகள் வேலை செய்யாது."
              />
            </AppItem>
          </div>
        </Section>
      </div>
      <Footer page={3} company={company} />
    </div>
  );
}

const DECLARATIONS: Bi[] = [
  ["The details I have given in this form are true. I know that false details can end my job.",
    "இந்தப் படிவத்தில் நான் கொடுத்த விவரங்கள் உண்மையானவை. தவறான விவரங்கள் என் வேலையை இழக்கச் செய்யலாம் என்பதை அறிவேன்."],
  ["I agree that the company may check my driving licence and documents with the authorities.",
    "என் ஓட்டுநர் உரிமத்தையும் ஆவணங்களையும் உரிய அதிகாரிகளிடம் நிறுவனம் சரிபார்க்க ஒப்புக்கொள்கிறேன்."],
  ["I agree that the company keeps a copy of my Aadhaar only for my employment records.",
    "என் ஆதார் நகலை என் பணிப் பதிவுகளுக்காக மட்டுமே நிறுவனம் வைத்திருக்க ஒப்புக்கொள்கிறேன்."],
  ["I have read, or had read to me, the Canaan Captain app page (page 3), and I agree to its use of the camera, location and internet as written there.",
    "Canaan Captain செயலி பக்கத்தை (பக்கம் 3) நான் படித்தேன் அல்லது எனக்குப் படித்துக் காட்டப்பட்டது. அதில் எழுதியுள்ளபடி கேமரா, இருப்பிடம், இணையம் ஆகியவற்றை செயலி பயன்படுத்த ஒப்புக்கொள்கிறேன்."],
];

function Page4({ company }: { company: IdCardCompany }) {
  return (
    <div className={s.page}>
      <RunningHead />
      <div className={s.body}>
        <Section n={9} t={["Declaration", "உறுதிமொழி"]}>
          <div className={s.consents}>
            {DECLARATIONS.map(([en, ta]) => (
              <div key={en} className={s.consent}>
                <P en={en} ta={ta} />
              </div>
            ))}
          </div>
          <div className={s.signRow}>
            <div className={s.field}>
              <div className={s.signLine} />
              <Label t={["Driver's signature", "ஓட்டுநர் கையொப்பம்"]} />
            </div>
            <div className={s.row} style={cols(2)}>
              <F t={["Date", "தேதி"]} />
              <F t={["Place", "இடம்"]} />
            </div>
            <div className={s.thumb}>
              <Both
                en={<span>Left thumb<br />impression<br />(if not signing)</span>}
                ta={<span className={s.ta}>இடது கை<br />பெருவிரல் ரேகை<br />(கையொப்பம்<br />இடாவிட்டால்)</span>}
              />
            </div>
          </div>
        </Section>

        {/* The office's part: English only, the office fills it. */}
        <div className={s.office}>
          <div className={s.officeHead}>For Office Use Only <Ta bracket className={s.officeTa}>அலுவலக பயன்பாட்டிற்கு மட்டும்</Ta></div>
          <div className={s.field}>
            <div className={s.label}>Documents received</div>
            <TickItems
              items={[
                "Aadhaar card copy", "Driving licence copy", "PAN card copy", "Bank passbook or cancelled cheque",
                "2 passport photos", "Address proof (if different)", "Medical fitness certificate", "Last employer's letter",
              ].map((d) => [d, ""] as const)}
            />
          </div>
          <div className={s.row} style={cols(3)}>
            <F t={["Driver ID allotted (CGI-D…)", ""]} />
            <F t={["Date of joining", ""]} />
            <F t={["App username issued", ""]} />
          </div>
          <div className={s.row} style={cols(3)}>
            <Ticks t={["Licence checked", ""]} items={[["Yes", ""], ["No", ""]]} />
            <Ticks t={["Agreement signed", ""]} items={[["Yes", ""], ["No", ""]]} />
            <Ticks t={["Form 11 filled", ""]} items={[["Yes", ""], ["No", ""]]} />
          </div>
          <div className={s.row} style={cols(3)}>
            <F t={["Entered in the ERP by", ""]} />
            <F t={["Approved by (name)", ""]} />
            <F t={["Signature", ""]} />
          </div>
        </div>
      </div>
      <Footer page={4} company={company} />
    </div>
  );
}

const inLang = (Page: (p: { company: IdCardCompany }) => React.ReactNode) =>
  function EnrollmentPage({ company, lang }: PageProps) {
    return <InLang lang={lang}><Page company={company} /></InLang>;
  };
export const EnrollmentPage1 = inLang(Page1);
export const EnrollmentPage2 = inLang(Page2);
export const EnrollmentPage3 = inLang(Page3);
export const EnrollmentPage4 = inLang(Page4);
