import { expect } from 'chai';
import { LevelKey } from '../../../src/loader/level-key';
import { arrayToHex } from '../../../src/utils/hex';
import { KeySystemFormats } from '../../../src/utils/mediakeys-helper';
import { parseMultiPssh } from '../../../src/utils/mp4-tools';
import {
  microsoftSampleV40,
  playReadyDataUri,
  playReadyKids,
  wrmHeaderV41,
  wrmHeaderV42,
  wrmHeaderV43,
} from '../../mocks/playready';

const [kid1, kid2, kid3] = playReadyKids;

function playReadyKey(uri: string, keyId?: string): LevelKey {
  return new LevelKey(
    'SAMPLE-AES',
    uri,
    KeySystemFormats.PLAYREADY,
    [1],
    null,
    keyId,
  );
}

function decryptKeyIdHex(levelKey: LevelKey): string | null {
  const decryptdata = levelKey.getDecryptData(0);
  return decryptdata?.keyId ? arrayToHex(decryptdata.keyId) : null;
}

describe('LevelKey', function () {
  beforeEach(function () {
    LevelKey.clearKeyUriToKeyIdMap();
  });

  describe('getDecryptData with PlayReady', function () {
    const multiKidHeaders = {
      'v4.2': wrmHeaderV42([kid1.guid, kid2.guid, kid3.guid]),
      'v4.3': wrmHeaderV43([kid1.guid, kid2.guid, kid3.guid]),
    };

    Object.entries(multiKidHeaders).forEach(([version, header]) => {
      it(`uses KEYID to select the key of a shared ${version} multi-KID header`, function () {
        const uri = playReadyDataUri(header);
        playReadyKids.forEach((kid) => {
          const levelKey = playReadyKey(uri, `0x${kid.hex}`);
          expect(decryptKeyIdHex(levelKey)).to.equal(kid.hex);
          expect(levelKey.pssh).to.be.an.instanceof(Uint8Array);
        });
      });

      it(`uses the first KID of a ${version} multi-KID header without KEYID`, function () {
        const levelKey = playReadyKey(playReadyDataUri(header));
        expect(decryptKeyIdHex(levelKey)).to.equal(kid1.hex);
      });
    });

    it('wraps the PlayReady Object in a PlayReady pssh box', function () {
      const levelKey = playReadyKey(
        playReadyDataUri(wrmHeaderV43([kid1.guid, kid2.guid])),
        `0x${kid2.hex}`,
      );
      levelKey.getDecryptData(0);
      const pssh = parseMultiPssh(levelKey.pssh!.buffer);
      expect(pssh).to.have.length(1);
      expect(pssh[0].systemId).to.equal('9a04f07998404286ab92e65be0885f95');
    });

    it('parses the KID of a single-KID v4.3 header', function () {
      const levelKey = playReadyKey(
        playReadyDataUri(wrmHeaderV43([kid1.guid])),
      );
      expect(decryptKeyIdHex(levelKey)).to.equal(
        '7e57c0de11114a1b9c2d3e4f5a6b7c8d',
      );
    });

    it('parses the KID of a single-KID v4.0 header', function () {
      const levelKey = playReadyKey(microsoftSampleV40.uri);
      expect(decryptKeyIdHex(levelKey)).to.equal(microsoftSampleV40.kid);
    });

    it('parses the KID of a single-KID v4.1 header', function () {
      const levelKey = playReadyKey(playReadyDataUri(wrmHeaderV41(kid3.guid)));
      expect(decryptKeyIdHex(levelKey)).to.equal(kid3.hex);
    });
  });

  describe('getDecryptData with FairPlay', function () {
    it('uses the KEYID of the PlayReady key over the first KID of its header', function () {
      const prUri = playReadyDataUri(
        wrmHeaderV42([kid1.guid, kid2.guid, kid3.guid]),
      );
      const levelKeys = {
        [KeySystemFormats.PLAYREADY]: playReadyKey(prUri, `0x${kid3.hex}`),
        [KeySystemFormats.FAIRPLAY]: new LevelKey(
          'SAMPLE-AES',
          'skd://any',
          KeySystemFormats.FAIRPLAY,
        ),
      };
      const decryptdata = levelKeys[KeySystemFormats.FAIRPLAY].getDecryptData(
        0,
        levelKeys,
      );
      expect(arrayToHex(decryptdata!.keyId!)).to.equal(kid3.hex);
    });

    it('uses the first KID of the PlayReady header without KEYID', function () {
      const prUri = playReadyDataUri(
        wrmHeaderV42([kid2.guid, kid1.guid, kid3.guid]),
      );
      const levelKeys = {
        [KeySystemFormats.PLAYREADY]: playReadyKey(prUri),
        [KeySystemFormats.FAIRPLAY]: new LevelKey(
          'SAMPLE-AES',
          'skd://any',
          KeySystemFormats.FAIRPLAY,
        ),
      };
      const decryptdata = levelKeys[KeySystemFormats.FAIRPLAY].getDecryptData(
        0,
        levelKeys,
      );
      expect(arrayToHex(decryptdata!.keyId!)).to.equal(kid2.hex);
    });
  });
});
