// KIDs as big-endian (CENC) hex and as the little-endian GUID base64 found in a PlayReady Header
export const playReadyKids = [
  { hex: '7e57c0de11114a1b9c2d3e4f5a6b7c8d', guid: '3sBXfhERG0qcLT5PWmt8jQ==' },
  { hex: '2b3c4d5e6f708192a3b4c5d6e7f8091a', guid: 'Xk08K3BvkoGjtMXW5/gJGg==' },
  { hex: '3c4d5e6f708192a3b4c5d6e7f8091a2b', guid: 'b15NPIFwo5K0xdbn+AkaKw==' },
];

// From https://learn.microsoft.com/en-us/playready/packaging/mp4-based-formats-supported-by-playready-clients?tabs=case4
export const microsoftSampleV40 = {
  uri: 'data:text/plain;charset=UTF-16;base64,xAEAAAEAAQC6ATwAVwBSAE0ASABFAEEARABFAFIAIAB4AG0AbABuAHMAPQAiAGgAdAB0AHAAOgAvAC8AcwBjAGgAZQBtAGEAcwAuAG0AaQBjAHIAbwBzAG8AZgB0AC4AYwBvAG0ALwBEAFIATQAvADIAMAAwADcALwAwADMALwBQAGwAYQB5AFIAZQBhAGQAeQBIAGUAYQBkAGUAcgAiACAAdgBlAHIAcwBpAG8AbgA9ACIANAAuADAALgAwAC4AMAAiAD4APABEAEEAVABBAD4APABQAFIATwBUAEUAQwBUAEkATgBGAE8APgA8AEsARQBZAEwARQBOAD4AMQA2ADwALwBLAEUAWQBMAEUATgA+ADwAQQBMAEcASQBEAD4AQQBFAFMAQwBUAFIAPAAvAEEATABHAEkARAA+ADwALwBQAFIATwBUAEUAQwBUAEkATgBGAE8APgA8AEsASQBEAD4AdgBHAFYAagBOAEsAZwBZAE0ARQBxAHAATwBMAGgAMQBWAGQAUgBUADAAQQA9AD0APAAvAEsASQBEAD4APAAvAEQAQQBUAEEAPgA8AC8AVwBSAE0ASABFAEEARABFAFIAPgA=',
  kid: '346365bc18a84a30a938b87555d453d0',
};

const xmlns = 'http://schemas.microsoft.com/DRM/2007/03/PlayReadyHeader';

export function wrmHeaderV40(kid: string): string {
  return `<WRMHEADER xmlns="${xmlns}" version="4.0.0.0"><DATA><PROTECTINFO><KEYLEN>16</KEYLEN><ALGID>AESCTR</ALGID></PROTECTINFO><KID>${kid}</KID></DATA></WRMHEADER>`;
}

export function wrmHeaderV41(kid: string): string {
  return `<WRMHEADER xmlns="${xmlns}" version="4.1.0.0"><DATA><PROTECTINFO><KID ALGID="AESCTR" VALUE="${kid}"></KID></PROTECTINFO></DATA></WRMHEADER>`;
}

export function wrmHeaderV42(kids: string[]): string {
  const kidElements = kids
    .map((kid) => `<KID ALGID="AESCTR" VALUE="${kid}"></KID>`)
    .join('');
  return `<WRMHEADER xmlns="${xmlns}" version="4.2.0.0"><DATA><PROTECTINFO><KIDS>${kidElements}</KIDS></PROTECTINFO></DATA></WRMHEADER>`;
}

export function wrmHeaderV43(kids: string[]): string {
  const kidElements = kids
    .map((kid) => `<KID ALGID="AESCBC" VALUE="${kid}"></KID>`)
    .join('');
  return `<WRMHEADER xmlns="${xmlns}" version="4.3.0.0"><DATA><PROTECTINFO><KIDS>${kidElements}</KIDS></PROTECTINFO></DATA></WRMHEADER>`;
}

// PlayReady Object: LE uint32 length, LE uint16 record count, then one type 1 (rights management header) record
export function playReadyObject(wrmHeader: string): Uint8Array<ArrayBuffer> {
  const recordLength = wrmHeader.length * 2;
  const length = 10 + recordLength;
  const bytes = new Uint8Array(length);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, length, true);
  view.setUint16(4, 1, true);
  view.setUint16(6, 1, true);
  view.setUint16(8, recordLength, true);
  for (let i = 0; i < wrmHeader.length; i++) {
    view.setUint16(10 + i * 2, wrmHeader.charCodeAt(i), true);
  }
  return bytes;
}

export function playReadyDataUri(wrmHeader: string): string {
  const bytes = playReadyObject(wrmHeader);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return `data:text/plain;charset=UTF-16;base64,${btoa(binary)}`;
}
