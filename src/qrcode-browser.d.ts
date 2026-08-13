declare module "qrcode/lib/browser" {
  interface QrOptions {
    width?: number;
    margin?: number;
    errorCorrectionLevel?: "L" | "M" | "Q" | "H";
    type?: "svg";
  }

  const QRCode: {
    toDataURL(text: string, options?: QrOptions): Promise<string>;
    toString(text: string, options?: QrOptions): Promise<string>;
  };
  export default QRCode;
}
