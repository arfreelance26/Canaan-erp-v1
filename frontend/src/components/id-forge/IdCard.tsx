import { RiUser3Fill as UserIcon, RiMapPin2Line as Pin, RiPhoneLine as Phone, RiMailLine as Mail, RiGlobalLine as Globe } from "@remixicon/react";
import type { IdCardCompany } from "@/lib/api";
import s from "./IdCard.module.css";

export type IdCardData = {
  photo: string | null;
  name: string;
  designation: string;
  dateOfBirth: string;
  bloodGroup: string;
  mobile: string;
  emergency: string;
};

/** Fixed lines on the back of every card. The contact details beside them
 *  are edited with Edit Profile (saved on the server, idForgeApi). */
const COMPANY_NAME = "CANAAN GLOBAL INTERNATIONAL";
const MOTTO = "COMMIT · ENDURE · ACHIEVE · SATISFY";

/** Front of the card: photo, name and the person's details; on the right the
 *  blood group, and the company seal above Issuing Authority (2026-12-22). */
export function IdCardFront({ data, seal }: { data: IdCardData; seal: string | null }) {
  return (
    <div className={`${s.card} ${s.front}`}>
      <img src="/companylogo-card.png" alt="Canaan Global" className={s.frontLogo} />

      <div className={s.photoWrap}>
        {data.photo ? (
          <img src={data.photo} alt={data.name} className={s.photo} />
        ) : (
          <div className={s.photo}><UserIcon /></div>
        )}
      </div>

      <div className={s.name}>{data.name}</div>
      <div className={s.designation}>{data.designation}</div>

      <div className={s.panel}>
        <PanelCurve side="front" />
        <div className={s.panelBody}>
          <div className={s.details}>
            <div>
              <div className={s.label}>Date of Birth</div>
              <div className={s.value}>{data.dateOfBirth}</div>
            </div>
            <div>
              <div className={s.label}>Mobile</div>
              <div className={s.value}>{data.mobile}</div>
            </div>
            <div>
              <div className={s.label}>Emergency Contact</div>
              <div className={s.value}>{data.emergency}</div>
            </div>
          </div>
          <div className={s.side}>
            {/* A slim strip, so the seal below gets most of the column. */}
            <div className={s.blood}>
              <div className={s.bloodLabel}>Blood<br />Group</div>
              <div className={s.bloodValue}>{data.bloodGroup}</div>
            </div>
            <div className={s.authority}>
              {/* Set in Edit Profile. Until then, a dotted box shows where it goes. */}
              {seal ? (
                <div className={s.seal}><img src={seal} alt="Company seal" /></div>
              ) : (
                <div className={`${s.seal} ${s.sealEmpty}`}>Seal</div>
              )}
              <div className={s.authorityLabel}>Issuing Authority</div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

/** The navy panel's curved top edge, with the gold line above it. Drawn as
 *  a picture (not inline SVG with a CSS flip) so the PDF export, which copies
 *  the card with html2canvas, draws it exactly as the screen does. The back
 *  uses the same curve mirrored. */
const CURVES = {
  front: ["M0 44 L0 30 C 110 30, 220 22, 324 11 L324 44 Z", "M0 21 C 110 21, 220 13, 324 2"],
  back: ["M324 44 L324 30 C 214 30, 104 22, 0 11 L0 44 Z", "M324 21 C 214 21, 104 13, 0 2"],
};
function curveSrc(side: keyof typeof CURVES): string {
  const [fill, line] = CURVES[side];
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 324 44" width="324" height="44" preserveAspectRatio="none">` +
    `<path d="${fill}" fill="#1f3354"/><path d="${line}" fill="none" stroke="#c9a23a" stroke-width="3"/></svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

function PanelCurve({ side }: { side: keyof typeof CURVES }) {
  return <img src={curveSrc(side)} alt="" aria-hidden="true" className={s.panelCurve} />;
}

/** Back of the card: the same for everyone. */
export function IdCardBack({ company }: { company: IdCardCompany }) {
  return (
    <div className={`${s.card} ${s.back}`}>
      <div className={s.backTop}>
        <img src="/companylogo-card.png" alt="Canaan Global" className={s.backLogo} />
        <div className={s.backName}>{COMPANY_NAME}</div>
        <div className={s.motto}>{MOTTO}</div>
      </div>
      <div className={s.backPanel}>
        <PanelCurve side="back" />
        <div className={s.backBody}>
          <div className={s.contact}>
            <div className={s.contactRow}><Pin /><span className={s.contactText}>{company.address}</span></div>
            <div className={s.contactRow}><Phone /><span className={s.contactText}>{company.phone}</span></div>
            <div className={s.contactRow}><Mail /><span className={s.contactText}>{company.email}</span></div>
            <div className={s.contactRow}><Globe /><span className={s.contactText}>{company.website}</span></div>
          </div>
          <div className={s.returnNote}>If found, please return this card<br />to the address above.</div>
        </div>
      </div>
    </div>
  );
}
