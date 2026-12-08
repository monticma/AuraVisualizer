/**
 * qr.ts — one QR code, generated locally.
 *
 * No image service, no CDN: the URL never leaves the machine, and the code
 * still renders when the laptop is offline (which is exactly when a headset on
 * the same LAN is the only way to reach the server).
 */
import qrcode from 'qrcode-generator';

/**
 * SVG markup for `text`, sized for a 320 px panel. Error correction `M` keeps
 * the code readable on a headset screen at arm's length while staying compact.
 */
export function qrSvg(text: string, cellSize = 6, margin = 4): string {
    const qr = qrcode(0, 'M');
    qr.addData(text);
    qr.make();
    return qr.createSvgTag({ cellSize, margin });
}
