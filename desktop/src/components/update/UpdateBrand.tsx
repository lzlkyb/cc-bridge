import { APP_INFO } from "../../lib/about";
import { BrandCoverArtwork } from "../ui/BrandCoverArtwork";
import { Icon } from "../ui/icon";

export function UpdateBrand({ currentVersion, version, tagline }: {
  currentVersion?: string; version: string; tagline?: string;
}) {
  const number = version.replace(/^v/, "");
  return <aside className="brand-cover update-brand" aria-label="升级版本">
    <span className="update-brand-name">{APP_INFO.name}</span>
    <BrandCoverArtwork />
    <div className="update-version-origin">{currentVersion ? `v${currentVersion.replace(/^v/, "")}` : "即将体验"}<Icon name="arrowRight" size={14} aria-hidden="true" /><span>升级至</span></div>
    <strong className="update-hero-version" data-long={number.length > 8 || undefined} title={number ? `v${number}` : "新版本"}>{number ? <><span>v</span>{number}</> : "新版本"}</strong>
    <p className="update-brand-caption">{tagline || APP_INFO.tagline}</p>
  </aside>;
}
