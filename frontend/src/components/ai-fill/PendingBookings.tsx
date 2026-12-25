"use client";

import { useState } from "react";
import dynamic from "next/dynamic";
import { Button } from "@/components/base/buttons/button";
import { Dialog } from "@/components/ui/Dialog";
import { aiFillApi } from "@/lib/api";
import { formatDateTime } from "@/lib/format-date";
import type { AiJob } from "@/types/ai-fill";

const FileViewer = dynamic(() => import("@/components/ui/FileViewer").then((m) => m.FileViewer));

/** Assign Trips: messages with trips still to book ("4 of 5 still to book"). */
export function PendingBookings({ jobs, onContinue, onRest, onDrop }: {
  jobs: AiJob[];
  onContinue: (job: AiJob) => void;
  onRest: (job: AiJob) => void;
  onDrop: (job: AiJob) => void;
}) {
  const [showing, setShowing] = useState<AiJob | null>(null);
  const [file, setFile] = useState<number | null>(null);
  if (jobs.length === 0) return null;
  return (
    <section aria-label="Still to book" className="rounded-3xl border border-border-button-default bg-background-primary-default p-5">
      <h2 className="text-headline-medium text-text-primary">Still to book</h2>
      <ul className="mt-2 divide-y divide-separator-border">
        {jobs.map((j) => (
          <li key={j.id} className="flex flex-wrap items-center gap-3 py-3">
            <div className="min-w-0 flex-1 basis-64">
              <p className="truncate text-body-medium text-text-primary">
                {j.like ? `${j.like.customer}, ${j.like.destination}` : j.customerSaid || "Customer not named"}
              </p>
              <p className="text-body-2-regular text-text-secondary">
                {j.total === 1 ? "Not booked yet" : `${j.left} of ${j.total} still to book`} · {j.by}, {formatDateTime(j.at)}
              </p>
            </div>
            <Button size="small" variant="ghost" onClick={() => setShowing(j)}>Message</Button>
            <Button size="small" variant="ghost" onClick={() => onDrop(j)}>Not needed</Button>
            <Button size="small" onClick={() => (j.like ? onRest(j) : onContinue(j))}>{j.like ? "Book the rest" : "Continue"}</Button>
          </li>
        ))}
      </ul>
      <Dialog open={showing !== null && file === null} onClose={() => setShowing(null)} title="The booking message" className="max-w-xl">
        <div className="flex flex-col gap-3">
          {showing?.text && <p className="whitespace-pre-wrap text-body-regular text-text-primary">{showing.text}</p>}
          <div className="flex flex-wrap gap-2">
            {showing?.files.map((id, i) => <Button key={id} size="small" variant="secondary" onClick={() => setFile(id)}>Photo {i + 1}</Button>)}
          </div>
        </div>
      </Dialog>
      {file !== null && (
        <FileViewer open url={`ai-fill/${file}`} title="Booking photo" filename={`booking-${file}.jpg`} load={() => aiFillApi.file(file)} onClose={() => setFile(null)} />
      )}
    </section>
  );
}
