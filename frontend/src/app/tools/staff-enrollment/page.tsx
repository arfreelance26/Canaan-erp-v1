"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { RiTeamLine as Team, RiDownloadLine as Download, RiLoader4Line as Loader } from "@remixicon/react";
import { useAuth } from "@/context/AuthContext";
import { idForgeApi, type IdCardCompany } from "@/lib/api";
import { showError } from "@/lib/feedback";
import { GlassSelect } from "@/components/ui/GlassSelect";
import type { EnrollmentLang } from "@/components/driver-enrollment/form-kit";
import { FORM_LANGS, LanguageSwitch, isFormLang } from "@/components/driver-enrollment/LanguageSwitch";
import { staffFormPages } from "@/components/staff-enrollment/StaffEnrollmentForm";
import { STAFF_ROLES, staffRole, type StaffRoleKey } from "@/components/staff-enrollment/staff-roles";

/** Until the saved company details load (the same ones ID Forge's Edit Profile sets). */
const COMPANY_FALLBACK: IdCardCompany = {
  address: "3/802 - 124, Opposite Emmanuel Beliver Church, Zion Nagar, Theri Road, Puthukottai, Tuticorin - 628103",
  phone: "0461 2900886",
  email: "canaanglobal@canaanglobal.com",
  website: "www.canaanglobal.com",
  seal: null,
};
const ROLE_OPTIONS = STAFF_ROLES.map((r) => ({ value: r.key, label: r.name[0] }));
const LANG_KEY = "staff-enrollment-lang";
const ROLE_KEY = "staff-enrollment-role";

/** Tools → Staff Enrollment (Admin only, like Driver Enrollment): the printed
 *  form a new staff member fills when joining. Each role gets its own form
 *  (its skills, its work in the ERP, what to keep private), in English,
 *  Tamil or both. Download saves it as an A4 PDF. */
export default function StaffEnrollmentPage() {
  const { user, ready } = useAuth();
  const router = useRouter();
  const isAdmin = user?.softwareDesignation === "Admin";
  const [company, setCompany] = useState<IdCardCompany>(COMPANY_FALLBACK);
  const [lang, setLangState] = useState<EnrollmentLang>("bi");
  const [roleKey, setRoleState] = useState<StaffRoleKey>("admin");
  const [downloading, setDownloading] = useState(false);
  const pagesRef = useRef<HTMLDivElement>(null);
  const role = staffRole(roleKey);

  useEffect(() => {
    if (ready && !isAdmin) router.replace("/");
  }, [ready, isAdmin, router]);

  useEffect(() => {
    if (!ready || !isAdmin) return;
    idForgeApi.company().then(setCompany).catch(() => {});
  }, [ready, isAdmin]);

  // The last language and role picked, in this browser.
  useEffect(() => {
    const l = window.localStorage.getItem(LANG_KEY);
    if (isFormLang(l)) setLangState(l);
    const r = window.localStorage.getItem(ROLE_KEY);
    if (STAFF_ROLES.some((x) => x.key === r)) setRoleState(r as StaffRoleKey);
  }, []);
  const remember = (key: string, v: string) => {
    try { window.localStorage.setItem(key, v); } catch { /* private mode: just not remembered */ }
  };
  function setLang(v: EnrollmentLang) { setLangState(v); remember(LANG_KEY, v); }
  function setRole(v: string) { setRoleState(v as StaffRoleKey); remember(ROLE_KEY, v); }

  async function download() {
    const pages = Array.from(pagesRef.current?.querySelectorAll<HTMLElement>("[data-form-page] > div") ?? []);
    if (!pages.length) return;
    setDownloading(true);
    try {
      const { downloadEnrollmentPdf } = await import("@/components/driver-enrollment/download-form");
      const file = FORM_LANGS.find((l) => l.value === lang)?.file ?? "";
      await downloadEnrollmentPdf(pages, `Staff Enrollment Form - ${role.name[0]} (${file}).pdf`);
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : "Couldn't make the form's PDF.");
    } finally {
      setDownloading(false);
    }
  }

  if (!ready || !isAdmin) return null;

  return (
    <div className="animate-stagger flex flex-col gap-6">
      <div className="flex flex-col gap-4 xl:flex-row xl:items-center xl:justify-between">
        <div className="flex items-center gap-3.5">
          <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border border-accent-border bg-accent-surface text-accent-text shadow-sm">
            <Team className="h-5 w-5" />
          </span>
          <div>
            <h1 className="text-title-1-semibold tracking-tight text-text-primary">Staff Enrollment</h1>
            <p className="mt-0.5 text-sm text-text-secondary">The form a new staff member fills and signs when joining, one for each role</p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <div data-tour="staff-enrollment-role" className="w-56">
            <GlassSelect value={roleKey} onChange={setRole} options={ROLE_OPTIONS} variant="pill" aria-label="Role" />
          </div>
          <LanguageSwitch value={lang} onChange={setLang} tour="staff-enrollment-language" />
          <button
            type="button"
            onClick={download}
            disabled={downloading}
            data-tour="staff-enrollment-download"
            className="flex h-10 items-center gap-2 whitespace-nowrap rounded-full bg-accent-solid px-5 text-body-medium text-on-solid shadow-sm transition duration-300 hover:bg-accent-solid-hover hover:shadow-md disabled:cursor-not-allowed disabled:opacity-60"
          >
            {downloading ? <Loader className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
            {downloading ? "Preparing…" : "Download PDF"}
          </button>
        </div>
      </div>

      {/* The A4 pages, scrolling sideways on a narrow screen. */}
      <div ref={pagesRef} className="overflow-x-auto rounded-3xl border border-separator-border bg-fill-1 px-6 py-10">
        <div className="mx-auto flex w-max flex-col items-center gap-10">
          {staffFormPages(lang).map((Page, i) => (
            <figure key={i} className="flex flex-col items-center gap-3">
              <div data-form-page>
                <Page company={company} lang={lang} role={role} />
              </div>
              <figcaption className="text-body-medium text-text-secondary">Page {i + 1}</figcaption>
            </figure>
          ))}
        </div>
      </div>
    </div>
  );
}
