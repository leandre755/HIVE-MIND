declare module 'qrcode-terminal';
declare module 'qrcode-terminal/vendor/QRCode/index.js' {
  export default class QRCode {
    constructor(version: number, errorCorrectLevel: number);
    addData(data: string): void;
    make(): void;
    getModuleCount(): number;
    isDark(row: number, col: number): boolean;
  }
}
declare module 'qrcode-terminal/vendor/QRCode/QRErrorCorrectLevel.js' {
  const levels: Record<'L' | 'M' | 'Q' | 'H', number>;
  export default levels;
}
declare module 'google-tts-api';
declare module 'pdfkit';
declare module 'mime-types';
declare module '@google/gemini-cli-devtools';
declare module 'ansi-regex';
declare module 'semver';
