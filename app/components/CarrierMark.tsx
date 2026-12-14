import { useState } from "react";

/**
 * Small carrier logo next to a tracking number. Logos live in /public/carriers/<slug>.svg.
 * Unknown carriers, or a logo file that's missing or fails to load, fall back to the
 * carrier's name so the cell is never empty.
 */
const CARRIERS: { slug: string; name: string; match: RegExp }[] = [
  { slug: "ups", name: "UPS", match: /\bups\b|united parcel/i },
  { slug: "canada-post", name: "Canada Post", match: /canada\s*post|postes\s*canada/i },
  { slug: "purolator", name: "Purolator", match: /purolator/i },
];

export function carrierOf(carrier: string | null | undefined) {
  return carrier ? CARRIERS.find((c) => c.match.test(carrier)) ?? null : null;
}

export function CarrierMark({ carrier }: { carrier: string | null | undefined }) {
  const known = carrierOf(carrier);
  const [failed, setFailed] = useState(false);
  if (!carrier) return null;
  if (!known || failed) return <>{`${carrier} `}</>;
  return (
    <img
      className="trk-carrier"
      src={`/carriers/${known.slug}.svg`}
      alt={known.name}
      title={known.name}
      width={16}
      height={16}
      onError={() => setFailed(true)}
    />
  );
}
