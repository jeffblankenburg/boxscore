// <games-carousel> is a custom element defined by https://kytheros.app/carousel.js.
// Attributes per the kytheros embed docs; any it doesn't get fall back to the
// page's Open Graph tags.
import type { DetailedHTMLProps, HTMLAttributes } from "react";

declare module "react" {
  namespace JSX {
    interface IntrinsicElements {
      "games-carousel": DetailedHTMLProps<HTMLAttributes<HTMLElement>, HTMLElement> & {
        game:         string;
        link?:        string;
        image?:       string;
        description?: string;
        heading?:     string;
      };
    }
  }
}
