import { Select } from "../ui/select";
import { useState } from "react";
import { hostOf } from "../../lib/mobileBridge";

/**
 * 二维码编码哪个地址。电脑有多个网卡（有线 + Wi-Fi、VPN 虚拟网卡）时，手机未必连得上
 * 排第一的那个，所以列出来让人选；只有一个地址时调用方不渲染这一块。
 */
export function QrAddressSelect({
  urls,
  onPick,
}: {
  urls: readonly string[];
  onPick: (url: string) => void;
}) {
  const [value, setValue] = useState(urls[0]);
  return (
    <label className="mb-qr-address">
      地址
      <Select
        aria-label="二维码使用的网络地址"
        value={value}
        onChange={(event) => {
          setValue(event.target.value);
          onPick(event.target.value);
        }}
      >
        {urls.map((url) => (
          <option key={url} value={url}>
            {hostOf(url)}
          </option>
        ))}
      </Select>
    </label>
  );
}
