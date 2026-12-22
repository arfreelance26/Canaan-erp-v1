import type { Bi } from "@/components/driver-enrollment/form-kit";

/** The staff roles a Staff Enrollment form is made for (2026-12-22), each with
 *  what it does in Canaan ERP. The work lists follow what each role can open
 *  (nav-config ROLE_HREFS): if a role's pages change, change its list here.
 *  The Yard Coordinator holds both Yard Supervisor and Maintenance
 *  (roles.ts ROLE_INCLUDES). "General" is for someone joining for other work
 *  whose ERP role isn't decided yet (it may be given later). */
export type StaffRoleKey = "admin" | "cm" | "accounts" | "maintenance" | "yardSupervisor" | "yardCoordinator" | "tsr" | "auditor" | "general";

export type StaffRole = {
  key: StaffRoleKey;
  name: Bi;
  /** The role picked for the account in Our Staff (software designation);
   *  empty for General, where the office writes it in if one is given later. */
  erpRole: string;
  /** Skills to tick on page 1 ("I know"). */
  skills: Bi[];
  /** What the role does in the ERP. */
  work: Bi[];
  /** What to keep private, for this role. */
  privacy: Bi;
  /** Admin's changes apply at once; everyone else's edits and deletes go to Admin. */
  admin?: boolean;
  /** No ERP role yet: page 3 talks about the work, and the account "if given". */
  general?: boolean;
  /** Marks attendance in the ERP (every role but Auditor). */
  attendance: boolean;
};

const COMPUTER: Bi = ["Computer and MS Excel", "கணினி, MS Excel"];

export const STAFF_ROLES: StaffRole[] = [
  {
    key: "admin",
    name: ["Admin", "நிர்வாகி"],
    erpRole: "Admin",
    admin: true,
    attendance: true,
    skills: [COMPUTER, ["Logistics operations", "சரக்குப் போக்குவரத்து செயல்பாடுகள்"], ["Accounts basics", "கணக்கியல் அடிப்படைகள்"], ["Managing a team", "குழுவை நிர்வகித்தல்"]],
    work: [
      ["See and manage every page of the ERP: trips, fleet, drivers, staff, money and reports.", "ERP-யின் எல்லாப் பக்கங்களையும் பார்த்து நிர்வகிப்பது: பயணங்கள், வாகனங்கள், ஓட்டுநர்கள், ஊழியர்கள், பணம், அறிக்கைகள்."],
      ["Approve or turn down the edit and delete requests other staff send.", "மற்ற ஊழியர்கள் அனுப்பும் திருத்த, நீக்கக் கோரிக்கைகளை ஏற்பது அல்லது மறுப்பது."],
      ["Create staff and driver accounts, set their roles, and reset logins and devices.", "ஊழியர், ஓட்டுநர் கணக்குகளை உருவாக்கி, பணிப் பொறுப்புகளை அமைத்து, உள்நுழைவுகளையும் சாதனங்களையும் மீட்டமைப்பது."],
      ["Set the company's rates and settings: batta, fuel cost, celebrations and more.", "நிறுவனத்தின் கட்டணங்கள், அமைப்புகளை அமைப்பது: பேட்டா, எரிபொருள் செலவு, கொண்டாட்டங்கள் முதலியன."],
      ["Watch Staff Activity: who logged in, and what they did.", "ஊழியர் செயல்பாட்டைக் கண்காணிப்பது: யார் உள்நுழைந்தார், என்ன செய்தார்."],
    ],
    privacy: ["You can see everything: salaries, bank details, customer rates and profits. Share none of it outside the company.", "சம்பளம், வங்கி விவரங்கள், வாடிக்கையாளர் கட்டணங்கள், லாபம் என எல்லாவற்றையும் நீங்கள் பார்க்கலாம். இவற்றில் எதையும் நிறுவனத்திற்கு வெளியே பகிர வேண்டாம்."],
  },
  {
    key: "cm",
    name: ["Commercial Manager", "வணிக மேலாளர்"],
    erpRole: "Commercial Manager",
    attendance: true,
    skills: [["Container and port logistics", "கண்டெய்னர், துறைமுகப் போக்குவரத்து"], ["Dealing with customers", "வாடிக்கையாளர்களைக் கையாளுதல்"], ["Planning trucks and drivers", "லாரிகள், ஓட்டுநர்களைத் திட்டமிடுதல்"], COMPUTER],
    work: [
      ["Book trips for customers, and assign a truck and a driver to each.", "வாடிக்கையாளர்களுக்குப் பயணங்களைப் பதிவு செய்து, ஒவ்வொன்றுக்கும் லாரியும் ஓட்டுநரும் ஒதுக்குவது."],
      ["Follow current trips until they close, and plan routes in the Trip Planner.", "நடப்புப் பயணங்கள் முடியும் வரை கண்காணிப்பது; Trip Planner-இல் வழிகளைத் திட்டமிடுவது."],
      ["Keep customers, facilities, drivers and the fleet up to date.", "வாடிக்கையாளர்கள், இடங்கள், ஓட்டுநர்கள், வாகனங்களின் விவரங்களைப் புதுப்பித்து வைப்பது."],
      ["Mark driver attendance, and handle leave requests and attendance corrections.", "ஓட்டுநர் வருகையைப் பதிவு செய்வது; விடுப்புக் கோரிக்கைகளையும் வருகைத் திருத்தங்களையும் கையாளுவது."],
      ["Set the default batta for each route.", "ஒவ்வொரு வழிக்கும் இயல்பான பேட்டாவை அமைப்பது."],
    ],
    privacy: ["You see customer rates, driver phone numbers and trip details. Keep them inside the company.", "வாடிக்கையாளர் கட்டணங்கள், ஓட்டுநர் தொலைபேசி எண்கள், பயண விவரங்களை நீங்கள் பார்ப்பீர்கள். அவற்றை நிறுவனத்திற்குள்ளேயே வைத்திருங்கள்."],
  },
  {
    key: "accounts",
    name: ["Accounts", "கணக்குப் பிரிவு"],
    erpRole: "Accounts",
    attendance: true,
    skills: [["Tally", "Tally"], ["GST and invoicing", "GST, விலைப்பட்டியல்"], ["Bank work and reconciliation", "வங்கிப் பணி, கணக்குச் சரிபார்ப்பு"], ["MS Excel", "MS Excel"]],
    work: [
      ["Verify closed trips and raise their invoices.", "முடிந்த பயணங்களைச் சரிபார்த்து விலைப்பட்டியல் தயாரிப்பது."],
      ["Pay drivers: salary, batta, halt pay and advances (Driver Compensation).", "ஓட்டுநர்களுக்குச் சம்பளம், பேட்டா, தங்கல் கூலி, முன்பணம் வழங்குவது (Driver Compensation)."],
      ["Approve payment requests, maintenance bills and in-trip repairs.", "பணக் கோரிக்கைகள், பராமரிப்புப் பில்கள், பயணத்தின்போது செய்த பழுதுபார்ப்புகளை அங்கீகரிப்பது."],
      ["Track truck EMIs, customer detention, finance documents and SAC codes.", "லாரி EMI, வாடிக்கையாளர் தாமதக் கட்டணம், நிதி ஆவணங்கள், SAC குறியீடுகளைக் கண்காணிப்பது."],
      ["Fix the trips the Auditor flags.", "தணிக்கையாளர் குறிக்கும் பயணங்களைச் சரிசெய்வது."],
    ],
    privacy: ["You see bank account numbers, salaries, invoices and customer rates. Never share them, and never pay into an account that isn't the person's own.", "வங்கிக் கணக்கு எண்கள், சம்பளம், விலைப்பட்டியல்கள், வாடிக்கையாளர் கட்டணங்களை நீங்கள் பார்ப்பீர்கள். அவற்றை ஒருபோதும் பகிர வேண்டாம்; உரியவரின் சொந்தக் கணக்கு அல்லாத எதிலும் பணம் செலுத்த வேண்டாம்."],
  },
  {
    key: "maintenance",
    name: ["Maintenance", "பராமரிப்பு"],
    erpRole: "Maintenance",
    attendance: true,
    skills: [["Truck tyres: fitting, rotation, retreading", "லாரி டயர்கள்: பொருத்துதல், இடமாற்றம், ரீட்ரெட்"], ["Truck maintenance and repairs", "லாரி பராமரிப்பு, பழுதுபார்ப்பு"], ["Dealing with vendors", "விற்பனையாளர்களுடன் பணிபுரிதல்"], COMPUTER],
    work: [
      ["Look after every truck's tyres (fitting, moving, retreading, discarding) and the tyre stock.", "ஒவ்வொரு லாரியின் டயர்களையும் (பொருத்துதல், மாற்றுதல், ரீட்ரெட், கழித்தல்) டயர் இருப்பையும் பராமரிப்பது."],
      ["Assign maintenance jobs, write their daily notes, and close them when done.", "பராமரிப்புப் பணிகளை ஒதுக்குவது, தினசரி குறிப்புகளை எழுதுவது, முடிந்ததும் மூடுவது."],
      ["Enter fuel and AdBlue fills, and check each truck's mileage.", "டீசல், AdBlue நிரப்புதல்களைப் பதிவு செய்து, ஒவ்வொரு லாரியின் மைலேஜைச் சரிபார்ப்பது."],
      ["Handle repair requests from drivers and trips.", "ஓட்டுநர்கள், பயணங்களிலிருந்து வரும் பழுதுபார்ப்புக் கோரிக்கைகளைக் கையாளுவது."],
      ["Keep the vendor list up to date.", "விற்பனையாளர் பட்டியலைப் புதுப்பித்து வைப்பது."],
    ],
    privacy: ["You see repair costs, vendor rates and fuel spending. Keep them inside the company, and take nothing from vendors.", "பழுதுபார்ப்புச் செலவுகள், விற்பனையாளர் கட்டணங்கள், எரிபொருள் செலவுகளை நீங்கள் பார்ப்பீர்கள். அவற்றை நிறுவனத்திற்குள்ளேயே வைத்திருங்கள்; விற்பனையாளர்களிடமிருந்து எதையும் பெற வேண்டாம்."],
  },
  {
    key: "yardSupervisor",
    name: ["Yard Supervisor", "யார்டு மேற்பார்வையாளர்"],
    erpRole: "Yard Supervisor",
    attendance: true,
    skills: [["Container yard work", "கண்டெய்னர் யார்டு பணி"], ["Checking trip sheets", "பயணத் தாள்களைச் சரிபார்த்தல்"], ["Handling cash", "பணத்தைக் கையாளுதல்"], ["Using a computer or phone", "கணினி அல்லது கைபேசி பயன்பாடு"]],
    work: [
      ["Collect each closed trip's sheet from the driver.", "முடிந்த ஒவ்வொரு பயணத்தின் தாளையும் ஓட்டுநரிடமிருந்து பெறுவது."],
      ["Check the advance the driver was given against the sheet.", "ஓட்டுநருக்குக் கொடுத்த முன்பணத்தைத் தாளுடன் ஒப்பிட்டுச் சரிபார்ப்பது."],
      ["Hand the sheets to the Trip Sheet Register desk.", "தாள்களைப் பயணத் தாள் பதிவாளரிடம் ஒப்படைப்பது."],
      ["See the trips waiting for the Auditor's check.", "தணிக்கையாளரின் சரிபார்ப்புக்குக் காத்திருக்கும் பயணங்களைப் பார்ப்பது."],
    ],
    privacy: ["You handle trip sheets and drivers' money. Keep every sheet safe, and record every rupee.", "பயணத் தாள்களையும் ஓட்டுநர்களின் பணத்தையும் நீங்கள் கையாளுவீர்கள். ஒவ்வொரு தாளையும் பாதுகாப்பாக வைத்து, ஒவ்வொரு ரூபாயையும் பதிவு செய்யுங்கள்."],
  },
  {
    key: "yardCoordinator",
    name: ["Yard Coordinator", "யார்டு ஒருங்கிணைப்பாளர்"],
    erpRole: "Yard Coordinator",
    attendance: true,
    skills: [["Container yard work", "கண்டெய்னர் யார்டு பணி"], ["Checking trip sheets", "பயணத் தாள்களைச் சரிபார்த்தல்"], ["Truck tyres and maintenance", "லாரி டயர்கள், பராமரிப்பு"], COMPUTER],
    work: [
      ["Everything a Yard Supervisor does: collect trip sheets from drivers, check their advances, and hand the sheets over.", "யார்டு மேற்பார்வையாளரின் எல்லாப் பணிகளும்: ஓட்டுநர்களிடமிருந்து பயணத் தாள்களைப் பெறுவது, முன்பணத்தைச் சரிபார்ப்பது, தாள்களை ஒப்படைப்பது."],
      ["Everything Maintenance does: tyres and tyre stock, maintenance jobs and their daily notes.", "பராமரிப்புப் பிரிவின் எல்லாப் பணிகளும்: டயர்கள், டயர் இருப்பு, பராமரிப்புப் பணிகள், அவற்றின் தினசரி குறிப்புகள்."],
      ["Enter fuel and AdBlue fills, and check each truck's mileage.", "டீசல், AdBlue நிரப்புதல்களைப் பதிவு செய்து, ஒவ்வொரு லாரியின் மைலேஜைச் சரிபார்ப்பது."],
      ["Handle repair requests, and keep the vendor list up to date.", "பழுதுபார்ப்புக் கோரிக்கைகளைக் கையாளுவது; விற்பனையாளர் பட்டியலைப் புதுப்பித்து வைப்பது."],
    ],
    privacy: ["You handle trip sheets, drivers' money, repair costs and vendor rates. Keep them safe and inside the company.", "பயணத் தாள்கள், ஓட்டுநர்களின் பணம், பழுதுபார்ப்புச் செலவுகள், விற்பனையாளர் கட்டணங்களை நீங்கள் கையாளுவீர்கள். அவற்றைப் பாதுகாப்பாக, நிறுவனத்திற்குள்ளேயே வைத்திருங்கள்."],
  },
  {
    key: "tsr",
    name: ["Trip Sheet Register", "பயணத் தாள் பதிவாளர்"],
    erpRole: "Trip Sheet Register",
    attendance: true,
    skills: [["Data entry and typing", "தரவு உள்ளீடு, தட்டச்சு"], ["Reading trip sheets and fuel bills", "பயணத் தாள்கள், எரிபொருள் பில்களைப் படித்தல்"], ["MS Excel", "MS Excel"], ["Checking numbers carefully", "எண்களைக் கவனமாகச் சரிபார்த்தல்"]],
    work: [
      ["Receive the trip sheets the yard brings, and enter each one: expenses, km and fuel.", "யார்டு கொண்டுவரும் பயணத் தாள்களைப் பெற்று, ஒவ்வொன்றையும் பதிவு செய்வது: செலவுகள், கி.மீ., எரிபொருள்."],
      ["Fix the trips the Auditor flags, and send them back for review.", "தணிக்கையாளர் குறிக்கும் பயணங்களைச் சரிசெய்து, மறுபார்வைக்குத் திருப்பி அனுப்புவது."],
      ["Check fuel and AdBlue fills against the sheets, and enter fills.", "எரிபொருள், AdBlue நிரப்புதல்களைத் தாள்களுடன் சரிபார்த்து, நிரப்புதல்களைப் பதிவு செய்வது."],
      ["Raise maintenance requests for trucks.", "லாரிகளுக்கான பராமரிப்புக் கோரிக்கைகளை எழுப்புவது."],
    ],
    privacy: ["You enter the money and km that drivers are paid on. Enter only what the sheet and bills show.", "ஓட்டுநர்களுக்குப் பணம் வழங்கப்படும் தொகைகளையும் கி.மீ.-யையும் நீங்கள் பதிவு செய்வீர்கள். தாளிலும் பில்களிலும் உள்ளதை மட்டுமே பதிவு செய்யுங்கள்."],
  },
  {
    key: "auditor",
    name: ["Auditor", "தணிக்கையாளர்"],
    erpRole: "Auditor",
    attendance: false,
    skills: [["Audit and checking records", "தணிக்கை, பதிவுகளைச் சரிபார்த்தல்"], ["Logistics knowledge", "சரக்குப் போக்குவரத்து அறிவு"], ["Accounts basics", "கணக்கியல் அடிப்படைகள்"], ["MS Excel", "MS Excel"]],
    work: [
      ["Check the trips Accounts has verified: booking sheet, trip sheet, km and money.", "கணக்குப் பிரிவு சரிபார்த்த பயணங்களைச் சோதிப்பது: முன்பதிவுத் தாள், பயணத் தாள், கி.மீ., பணம்."],
      ["Sign off each trip that is right, or flag it with a clear reason.", "சரியான ஒவ்வொரு பயணத்துக்கும் ஒப்புதல் அளிப்பது, அல்லது தெளிவான காரணத்துடன் குறிப்பது."],
      ["Keep each driver's and truck's record (Driver Record, Vehicle Record).", "ஒவ்வொரு ஓட்டுநர், லாரியின் பதிவைப் பராமரிப்பது (Driver Record, Vehicle Record)."],
      ["You can look at trips, but not change them.", "பயணங்களைப் பார்க்கலாம், ஆனால் மாற்ற முடியாது."],
    ],
    privacy: ["What you find stays between you and the management. Be fair: check the facts, not the people.", "நீங்கள் கண்டறிவது உங்களுக்கும் நிர்வாகத்துக்கும் இடையில் மட்டுமே. நியாயமாக இருங்கள்: நபர்களை அல்ல, உண்மைகளைச் சரிபாருங்கள்."],
  },
  {
    key: "general",
    name: ["General", "பொதுப் பணி"],
    erpRole: "",
    general: true,
    attendance: true,
    skills: [COMPUTER, ["Office work", "அலுவலகப் பணி"], ["Logistics or transport work", "சரக்குப் போக்குவரத்துப் பணி"], ["Driving (with licence)", "வாகனம் ஓட்டுதல் (உரிமத்துடன்)"]],
    work: [
      ["You do the work the management gives you. It may change as the company needs.", "நிர்வாகம் வழங்கும் பணியை நீங்கள் செய்வீர்கள். நிறுவனத்தின் தேவைக்கேற்ப அது மாறலாம்."],
      ["You may not use Canaan ERP, the company's software, yet.", "நிறுவனத்தின் மென்பொருளான Canaan ERP-ஐ இப்போது நீங்கள் பயன்படுத்தாமல் இருக்கலாம்."],
      ["If you are given an ERP account later, the office tells you your role, and section 8 applies from that day.", "பின்னர் ERP கணக்கு வழங்கப்பட்டால், உங்கள் பணிப் பொறுப்பை அலுவலகம் தெரிவிக்கும்; அன்று முதல் பிரிவு 8 பொருந்தும்."],
    ],
    privacy: ["Whatever you see or hear about the company's customers, rates, money, drivers and staff stays inside the company.", "நிறுவனத்தின் வாடிக்கையாளர்கள், கட்டணங்கள், பணம், ஓட்டுநர்கள், ஊழியர்கள் பற்றி நீங்கள் பார்ப்பதும் கேட்பதும் நிறுவனத்திற்குள்ளேயே இருக்க வேண்டும்."],
  },
];

export const staffRole = (key: StaffRoleKey) => STAFF_ROLES.find((r) => r.key === key) ?? STAFF_ROLES[0];
