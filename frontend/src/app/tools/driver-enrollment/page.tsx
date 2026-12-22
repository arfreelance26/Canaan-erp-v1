"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { RiUserAddLine as UserAdd, RiDownloadLine as Download, RiLoader4Line as Loader } from "@remixicon/react";
import { useAuth } from "@/context/AuthContext";
import { idForgeApi, type IdCardCompany } from "@/lib/api";
import { showError } from "@/lib/feedback";
import { EnrollmentPage1, EnrollmentPage2, EnrollmentPage3, EnrollmentPage4, type EnrollmentLang } from "@/components/driver-enrollment/EnrollmentForm";
import { FORM_LANGS as LANGS, LanguageSwitch, isFormLang } from "@/components/driver-enrollment/LanguageSwitch";

const LANG_KEY = "driver-enrollment-lang";

/** Until the saved company details load (the same ones ID Forge's Edit Profile sets). */
const COMPANY_FALLBACK: IdCardCompany = {
  address: "3/802 - 124, Opposite Emmanuel Beliver Church, Zion Nagar, Theri Road, Puthukottai, Tuticorin - 628103",
  phone: "0461 2900886",
  email: "canaanglobal@canaanglobal.com",
  website: "www.canaanglobal.com",
  seal: null,
};

/** Tools → Driver Enrollment (Admin only, like ID Forge): the printed form a
 *  new driver fills when joining, with what the Canaan Captain app asks of
 *  his phone, to read before he signs. Download saves it as an A4 PDF. */
export default function DriverEnrollmentPage() {
  const { user, ready } = useAuth();
  const router = useRouter();
  const isAdmin = user?.softwareDesignation === "Admin";
  const [company, setCompany] = useState<IdCardCompany>(COMPANY_FALLBACK);
  const [downloading, setDownloading] = useState(false);
  const [lang, setLangState] = useState<EnrollmentLang>("bi");
  useEffect(() => {
    const saved = window.localStorage.getItem(LANG_KEY);
    if (isFormLang(saved)) setLangState(saved);
  }, []);
  function setLang(v: EnrollmentLang) {
    setLangState(v);
    try { window.localStorage.setItem(LANG_KEY, v); } catch { /* private mode: just not remembered */ }
  }
  const pagesRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (ready && !isAdmin) router.replace("/");
  }, [ready, isAdmin, router]);

  useEffect(() => {
    if (!ready || !isAdmin) return;
    idForgeApi.company().then(setCompany).catch(() => {});
  }, [ready, isAdmin]);

  async function download() {
    const pages = Array.from(pagesRef.current?.querySelectorAll<HTMLElement>("[data-form-page] > div") ?? []);
    if (!pages.length) return;
    setDownloading(true);
    try {
      const { downloadEnrollmentPdf } = await import("@/components/driver-enrollment/download-form");
      const file = LANGS.find((l) => l.value === lang)?.file ?? "";
      await downloadEnrollmentPdf(pages, `Driver Enrollment Form (${file}).pdf`);
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : "Couldn't make the form's PDF.");
    } finally {
      setDownloading(false);
    }
  }

  if (!ready || !isAdmin) return null;

  return (
    <div className="animate-stagger flex flex-col gap-6">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-3.5">
          <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border border-accent-border bg-accent-surface text-accent-text shadow-sm">
            <UserAdd className="h-5 w-5" />
          </span>
          <div>
            <h1 className="text-title-1-semibold tracking-tight text-text-primary">Driver Enrollment</h1>
            <p className="mt-0.5 text-sm text-text-secondary">The form a new driver fills and signs when joining</p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-3">
        {/* Language: English, Tamil, or both. */}
        <LanguageSwitch value={lang} onChange={setLang} tour="enrollment-language" />
        <button
          type="button"
          onClick={download}
          disabled={downloading}
          data-tour="enrollment-download"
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
          {[EnrollmentPage1, EnrollmentPage2, EnrollmentPage3, EnrollmentPage4].map((Page, i) => (
            <figure key={i} className="flex flex-col items-center gap-3">
              <div data-form-page>
                <Page company={company} lang={lang} />
              </div>
              <figcaption className="text-body-medium text-text-secondary">Page {i + 1}</figcaption>
            </figure>
          ))}
        </div>
      </div>
    </div>
  );
}
