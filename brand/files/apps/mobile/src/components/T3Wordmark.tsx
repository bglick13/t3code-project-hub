import type { ColorValue } from "react-native";
import Svg, { Path } from "react-native-svg";
import { withUniwind } from "uniwind";

const ThemedPath = withUniwind(Path);

const SPOKES = "M512 414V292M612.4 588L718 649M411.6 588L306 649";
const NODES =
  "M242 649a64 64 0 1 0 128 0a64 64 0 1 0 -128 0ZM654 649a64 64 0 1 0 128 0a64 64 0 1 0 -128 0ZM448 292a64 64 0 1 0 128 0a64 64 0 1 0 -128 0ZM396 530a116 116 0 1 0 232 0a116 116 0 1 0 -232 0ZM460 530a52 52 0 1 0 104 0a52 52 0 1 0 -104 0Z";

/** The B3 Project Hub glyph. Keeps upstream's export name and props so call sites stay unchanged. */
export function T3Wordmark(props: {
  readonly height: number;
  readonly color?: ColorValue;
  readonly colorClassName?: string;
}) {
  const aspectRatio = 540 / 485;
  return (
    <Svg
      accessibilityLabel="{{displayName}}"
      height={props.height}
      width={props.height * aspectRatio}
      viewBox="242 228 540 485"
    >
      <ThemedPath
        d={SPOKES}
        color={props.color}
        colorClassName={props.colorClassName}
        fill="none"
        stroke="currentColor"
        strokeWidth={28}
        strokeLinecap="round"
      />
      <ThemedPath
        d={NODES}
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
        fillRule="evenodd"
      />
    </Svg>
  );
}
