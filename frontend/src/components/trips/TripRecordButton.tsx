"use client";

import { useEffect, useState } from "react";
import { RiFilePdf2Line } from "@remixicon/react";
import { Button } from "@/components/base/buttons/button";
import { FileViewer } from "@/components/ui/FileViewer";
import { tripsApi } from "@/lib/api";

/** Opens the trip's papers as one PDF: its record, kept in the database once the
 *  trip sheet is saved. Shows nothing while the trip has none. */
export function TripRecordButton({ tripDbId, tripCode, version }: {
  tripDbId: string;
  tripCode: string;
  /** Changes when the trip's papers do. */
  version: string;
}) {
  const [record, setRecord] = useState<Awaited<ReturnType<typeof tripsApi.record>>>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    let live = true;
    tripsApi.record(tripDbId).then((r) => { if (live) setRecord(r); }).catch(() => { if (live) setRecord(null); });
    return () => { live = false; };
  }, [tripDbId, version]);
  if (!record) return null;
  return (
    <>
      <Button type="button" variant="ghost" size="small" leadingIcon={RiFilePdf2Line} onClick={() => setOpen(true)}
        title={`The trip's papers as one PDF: ${record.pages} page${record.pages === 1 ? "" : "s"}`}>
        PDF
      </Button>
      <FileViewer open={open} onClose={() => setOpen(false)} url={`trip-record:${tripDbId}:${record.made_at}`} title={`Trip papers · ${tripCode}`}
        kind="pdf" filename={`${tripCode}-papers.pdf`} load={() => tripsApi.recordPdf(tripDbId)} />
    </>
  );
}
