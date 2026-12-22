"use client";

import { useEffect, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { useRouter } from "next/navigation";
import { RiProfileLine as IdCard, RiEditLine as Edit, RiAddLine as Plus, RiDownloadLine as Download, RiLoader4Line as Loader } from "@remixicon/react";
import { useAuth } from "@/context/AuthContext";
import { IdCardBack, IdCardFront, type IdCardData } from "@/components/id-forge/IdCard";
import { idForgeApi, type IdCardCompany } from "@/lib/api";
import { showError } from "@/lib/feedback";

const EditCompanyDialog = dynamic(() => import("@/components/id-forge/EditCompanyDialog").then((m) => m.EditCompanyDialog));
const CreateCardDialog = dynamic(() => import("@/components/id-forge/CreateCardDialog").then((m) => m.CreateCardDialog));

/** Shown on the back until the saved details load. */
const COMPANY_FALLBACK: IdCardCompany = {
  address: "3/802 - 124, Opposite Emmanuel Beliver Church, Zion Nagar, Theri Road, Puthukottai, Tuticorin - 628103",
  phone: "0461 2900886",
  email: "canaanglobal@canaanglobal.com",
  website: "www.canaanglobal.com",
  seal: null,
};

const SECONDARY_BUTTON =
  "flex h-10 items-center gap-1.5 whitespace-nowrap rounded-full border border-border-button-default bg-background-primary-default px-4 text-body-semibold text-text-primary shadow-sm transition duration-300 hover:bg-fill-2";

/** Placeholder text showing where each detail goes, until a person is picked. */
const SAMPLE: IdCardData = {
  photo: null,
  name: "Your Name Here",
  designation: "Designation",
  dateOfBirth: "DD Mon YYYY",
  bloodGroup: "—",
  mobile: "+91 XXXXX XXXXX",
  emergency: "+91 XXXXX XXXXX",
};

export default function IdForgePage() {
  const { user, ready } = useAuth();
  const router = useRouter();
  const isAdmin = user?.softwareDesignation === "Admin";

  const [company, setCompany] = useState<IdCardCompany>(COMPANY_FALLBACK);
  const [card, setCard] = useState<IdCardData>(SAMPLE);
  const [editOpen, setEditOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const frontRef = useRef<HTMLDivElement>(null);
  const backRef = useRef<HTMLDivElement>(null);
  const created = card !== SAMPLE;

  async function download() {
    const front = frontRef.current?.firstElementChild;
    const back = backRef.current?.firstElementChild;
    if (!(front instanceof HTMLElement) || !(back instanceof HTMLElement)) return;
    setDownloading(true);
    try {
      const { downloadCardPdf } = await import("@/components/id-forge/download-card");
      await downloadCardPdf(front, back, `ID Card - ${card.name}.pdf`);
    } catch (err: unknown) {
      showError(err instanceof Error ? err.message : "Couldn't make the card's PDF.");
    } finally {
      setDownloading(false);
    }
  }

  useEffect(() => {
    if (ready && !isAdmin) router.replace("/");
  }, [ready, isAdmin, router]);

  useEffect(() => {
    if (!ready || !isAdmin) return;
    idForgeApi
      .company()
      .then(setCompany)
      .catch((err: unknown) => showError(err instanceof Error ? err.message : "Couldn't load the company details."));
  }, [ready, isAdmin]);

  if (!ready || !isAdmin) return null;

  return (
    <div className="animate-stagger flex flex-col gap-6">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-3.5">
          <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border border-accent-border bg-accent-surface text-accent-text shadow-sm">
            <IdCard className="h-5 w-5" />
          </span>
          <div>
            <h1 className="text-title-1-semibold tracking-tight text-text-primary">ID Forge</h1>
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-3">
          <button type="button" onClick={() => setEditOpen(true)} className={SECONDARY_BUTTON}>
            <Edit className="h-4 w-4" />
            Edit Profile
          </button>
          <button
            type="button"
            onClick={download}
            disabled={!created || downloading}
            title={created ? "Save the front and back as a PDF, ready to print" : "Create a card first"}
            className={`${SECONDARY_BUTTON} disabled:cursor-not-allowed disabled:opacity-50`}
          >
            {downloading ? <Loader className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
            {downloading ? "Preparing…" : "Download"}
          </button>
          <button
            type="button"
            onClick={() => setCreateOpen(true)}
            className="flex h-10 items-center gap-2 whitespace-nowrap rounded-full bg-accent-solid px-5 text-body-medium text-on-solid shadow-sm transition duration-300 hover:bg-accent-solid-hover hover:shadow-md"
          >
            <Plus className="h-4 w-4" />
            Create
          </button>
        </div>
      </div>

      <div className="flex flex-wrap items-start justify-center gap-10 rounded-3xl border border-separator-border bg-fill-1 px-6 py-10">
        <figure className="flex flex-col items-center gap-3">
          <div ref={frontRef}>
            <IdCardFront data={card} seal={company.seal} />
          </div>
          <figcaption className="text-body-medium text-text-secondary">Front</figcaption>
        </figure>
        <figure className="flex flex-col items-center gap-3">
          <div ref={backRef}>
            <IdCardBack company={company} />
          </div>
          <figcaption className="text-body-medium text-text-secondary">Back</figcaption>
        </figure>
      </div>

      <EditCompanyDialog open={editOpen} company={company} onClose={() => setEditOpen(false)} onSaved={setCompany} />
      <CreateCardDialog open={createOpen} onClose={() => setCreateOpen(false)} onCreate={setCard} />
    </div>
  );
}
