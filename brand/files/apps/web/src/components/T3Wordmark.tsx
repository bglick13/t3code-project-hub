import type { SVGProps } from "react";

const SPOKES = "M512 414V292M612.4 588L718 649M411.6 588L306 649";
const NODES =
  "M242 649a64 64 0 1 0 128 0a64 64 0 1 0 -128 0ZM654 649a64 64 0 1 0 128 0a64 64 0 1 0 -128 0ZM448 292a64 64 0 1 0 128 0a64 64 0 1 0 -128 0ZM396 530a116 116 0 1 0 232 0a116 116 0 1 0 -232 0ZM460 530a52 52 0 1 0 104 0a52 52 0 1 0 -104 0Z";

/** The B3 Project Hub glyph. Keeps upstream's export name and props so call sites stay unchanged. */
export function T3Wordmark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...props} viewBox="242 228 540 485" xmlns="http://www.w3.org/2000/svg">
      <path d={SPOKES} fill="none" stroke="currentColor" strokeWidth={28} strokeLinecap="round" />
      <path d={NODES} fill="currentColor" fillRule="evenodd" />
    </svg>
  );
}
