import { APP_INFO } from "../../lib/about";
import { BrandCoverArtwork } from "../ui/BrandCoverArtwork";

export function AboutBrandCover() {
  return (
    <div className="brand-cover about-brand-cover">
      <div>
        <strong className="about-brand-cover-name">{APP_INFO.name}</strong>
        <p>{APP_INFO.tagline}</p>
      </div>
      <BrandCoverArtwork />
    </div>
  );
}
