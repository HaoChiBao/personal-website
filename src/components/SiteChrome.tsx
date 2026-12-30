import type { ReactNode } from "react";
import { preload } from "react-dom";
import FireworksBackground from "@/components/FireworksBackground";
import EyeButton from "@/components/EyeButton";
import ForestBackground from "@/components/ForestBackground";
import FooterSocials from "@/components/FooterSocials";
import LoadingScreen from "@/components/LoadingScreen";
import RetroTV from "@/components/RetroTV";
import StickyNotes from "@/components/StickyNotes";
import { profile } from "@/content";
import { loadLetterVariants } from "@/lib/letter-assets";
import { firstVariantUrls } from "@/lib/letter-urls";
import { SHOW_STICKY_NOTES } from "@/lib/sticky-notes";
import { DEFAULT_PAGE_TV_SCALE } from "@/lib/tv-desk-settings";

type Props = {
  children: ReactNode;
  forest?: boolean;
};

export default function SiteChrome({ children, forest = false }: Props) {
  const letterVariants = loadLetterVariants();
  for (const href of firstVariantUrls(profile.name, letterVariants)) {
    preload(href, { as: "image", fetchPriority: "high" });
  }

  return (
    <>
      <LoadingScreen text={profile.name} variants={letterVariants} />
      {forest ? <ForestBackground /> : null}
      <FireworksBackground />
      {forest || !SHOW_STICKY_NOTES ? null : <StickyNotes />}
      <div className="site">{children}</div>
      {forest ? (
        <RetroTV scale={1} showDesk />
      ) : (
        <footer className="site-footer">
          <RetroTV
            scale={DEFAULT_PAGE_TV_SCALE}
            showDesk={false}
            docked
          />
          <p className="site-footer__motto">
            A dumbass in motion achieves more
            <br />
            than a genius at rest.
          </p>
          <FooterSocials />
        </footer>
      )}
      <EyeButton />
    </>
  );
}
