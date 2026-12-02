import { createContext } from "react";

// Keep folded <details> bodies mounted during artifact annotation so offsets stay invariant.
export const MarkdownAnnotationContext = createContext(false);
