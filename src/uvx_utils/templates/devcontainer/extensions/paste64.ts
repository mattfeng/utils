import { Buffer } from "node:buffer";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

/** Convert pasted image data URLs at submission, before they reach the model. */
export default function paste64(pi: ExtensionAPI): void {
  pi.on("input", (event) => {
    const images = [...(event.images ?? [])];
    const text = event.text.replace(
      /data:(image\/(?:png|jpe?g|gif|webp));base64,([a-z0-9+/]+={0,2})(?![a-z0-9+/=])/gi,
      (url: string, mimeType: string, data: string) => {
        const canonical = Buffer.from(data, "base64").toString("base64");
        if (data !== canonical && data !== canonical.replace(/=+$/, "")) {
          return url;
        }

        const mime = mimeType.toLowerCase();
        images.push({
          type: "image",
          mimeType: mime === "image/jpg" ? "image/jpeg" : mime,
          data: canonical,
        });
        return "";
      },
    );

    if (images.length === (event.images?.length ?? 0)) return;
    return { text, images };
  });
}
