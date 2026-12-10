import { expect } from 'chai';
import { arrayToHex } from '../../../src/utils/hex';
import { convertDataUriToArrayBytes } from '../../../src/utils/keysystem-util';
import {
  parsePlayReadyWRM,
  parsePlayReadyWRMKeyIds,
} from '../../../src/utils/mediakeys-helper';
import {
  microsoftSampleV40,
  playReadyKids,
  playReadyObject,
  wrmHeaderV40,
  wrmHeaderV41,
  wrmHeaderV42,
  wrmHeaderV43,
} from '../../mocks/playready';

const [kid1, kid2, kid3] = playReadyKids;

describe('mediakeys-helper', function () {
  describe('parsePlayReadyWRM', function () {
    it('parses the KID of a v4.0 header from a data URI', function () {
      const bytes = convertDataUriToArrayBytes(microsoftSampleV40.uri)!;
      expect(arrayToHex(parsePlayReadyWRM(bytes)!)).to.equal(
        microsoftSampleV40.kid,
      );
    });

    it('converts the little-endian GUID of a KID to big-endian', function () {
      const keyId = parsePlayReadyWRM(
        playReadyObject(wrmHeaderV43([kid1.guid])),
      );
      expect(arrayToHex(keyId!)).to.equal('7e57c0de11114a1b9c2d3e4f5a6b7c8d');
    });

    it('parses the KID of v4.0 and v4.1 headers', function () {
      expect(
        arrayToHex(
          parsePlayReadyWRM(playReadyObject(wrmHeaderV40(kid2.guid)))!,
        ),
      ).to.equal(kid2.hex);
      expect(
        arrayToHex(
          parsePlayReadyWRM(playReadyObject(wrmHeaderV41(kid2.guid)))!,
        ),
      ).to.equal(kid2.hex);
    });

    it('returns the first KID of a multi-KID header', function () {
      const bytes = playReadyObject(
        wrmHeaderV42([kid3.guid, kid1.guid, kid2.guid]),
      );
      expect(arrayToHex(parsePlayReadyWRM(bytes)!)).to.equal(kid3.hex);
    });

    it('returns null when the header has no KID', function () {
      expect(parsePlayReadyWRM(playReadyObject(wrmHeaderV42([])))).to.be.null;
    });
  });

  describe('parsePlayReadyWRMKeyIds', function () {
    it('parses every KID of a v4.2 header in order', function () {
      const bytes = playReadyObject(
        wrmHeaderV42([kid1.guid, kid2.guid, kid3.guid]),
      );
      expect(parsePlayReadyWRMKeyIds(bytes).map(arrayToHex)).to.deep.equal([
        kid1.hex,
        kid2.hex,
        kid3.hex,
      ]);
    });

    it('parses every KID of a v4.3 header in order', function () {
      const bytes = playReadyObject(
        wrmHeaderV43([kid2.guid, kid3.guid, kid1.guid]),
      );
      expect(parsePlayReadyWRMKeyIds(bytes).map(arrayToHex)).to.deep.equal([
        kid2.hex,
        kid3.hex,
        kid1.hex,
      ]);
    });

    it('parses the single KID of a v4.0 header', function () {
      const bytes = convertDataUriToArrayBytes(microsoftSampleV40.uri)!;
      expect(parsePlayReadyWRMKeyIds(bytes).map(arrayToHex)).to.deep.equal([
        microsoftSampleV40.kid,
      ]);
    });
  });
});
