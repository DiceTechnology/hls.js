import { expect } from 'chai';
import { findBox, mp4Box } from '../../../src/utils/mp4-tools';
import { fakeEncryption } from '../../../src/utils/playready-workaround';

const type = (fourCC: string) => fourCC.split('').map((c) => c.charCodeAt(0));
const box = (fourCC: string, ...payload: Uint8Array[]) =>
  mp4Box(type(fourCC), ...payload);

const ftyp = box('ftyp', new Uint8Array(8));
const stsd = box(
  'stsd',
  new Uint8Array([0, 0, 0, 0, 0, 0, 0, 1]),
  box('mp4a', new Uint8Array(28)),
);
const trak = (...payload: Uint8Array[]) => box('trak', ...payload);
const initSegment = (...moovPayload: Uint8Array[]) => {
  const moov = box('moov', ...moovPayload);
  const out = new Uint8Array(ftyp.length + moov.length);
  out.set(ftyp);
  out.set(moov, ftyp.length);
  return out;
};

describe('PlayReady workaround: fakeEncryption', function () {
  it('adds an encrypted sample entry to a single trak init segment', function () {
    const input = initSegment(
      trak(box('mdia', box('minf', box('stbl', stsd)))),
    );

    const output = fakeEncryption(input);

    expect(output).to.not.equal(input);
    expect(
      findBox(output, ['moov', 'trak', 'mdia', 'minf', 'stbl', 'stsd']),
    ).to.have.length(1);
    const entries = findBox(output, [
      'moov',
      'trak',
      'mdia',
      'minf',
      'stbl',
      'stsd',
    ])[0];
    expect(String.fromCharCode(...entries.subarray(12, 16))).to.equal('mp4a');
    expect(findBox(entries.subarray(8), ['enca'])).to.have.length(1);
  });

  const malformed: Record<string, Uint8Array> = {
    'no moov': ftyp,
    'no trak': initSegment(box('mvhd', new Uint8Array(4))),
    'two traks': initSegment(trak(), trak()),
    'no mdia': initSegment(trak(box('tkhd', new Uint8Array(4)))),
    'no minf': initSegment(trak(box('mdia', box('mdhd', new Uint8Array(4))))),
    'no stbl': initSegment(trak(box('mdia', box('minf')))),
    'no stsd': initSegment(trak(box('mdia', box('minf', box('stbl'))))),
  };

  Object.keys(malformed).forEach((name) => {
    it(`returns the input unchanged when there is ${name}`, function () {
      const input = malformed[name];

      expect(fakeEncryption(input)).to.equal(input);
    });
  });

  it('returns the input unchanged when the init segment is truncated', function () {
    const full = initSegment(trak(box('mdia', box('minf', box('stbl', stsd)))));
    const input = full.subarray(0, full.length - 10);

    expect(fakeEncryption(input)).to.equal(input);
  });
});
