import bundledIcon from "../../../src-tauri/icons/icon.png";
import "./brand-cover.css";

export function BrandCoverArtwork() {
  return (
    <div className="brand-cover-art" aria-hidden="true">
      {/* 高 DPI 下用打包原图，避免把应用内的 128 px 小图放大。 */}
      <img src="/icon.png" srcSet={`${bundledIcon} 2x`} width={128} height={128} alt="" />
    </div>
  );
}
