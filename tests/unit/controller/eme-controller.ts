import { expect, use } from 'chai';
import { EventEmitter } from 'eventemitter3';
import { fakeXhr } from 'nise';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import EMEController from '../../../src/controller/eme-controller';
import { ErrorDetails } from '../../../src/errors';
import { Events } from '../../../src/events';
import Hls from '../../../src/hls';
import { Fragment } from '../../../src/loader/fragment';
import { LevelKey } from '../../../src/loader/level-key';
import { LoadStats } from '../../../src/loader/load-stats';
import { PlaylistLevelType } from '../../../src/types/loader';
import { AttrList } from '../../../src/utils/attr-list';
import { arrayToHex, hexToArrayBuffer } from '../../../src/utils/hex';
import { changeEndianness } from '../../../src/utils/keysystem-util';
import {
  KeySystemFormats,
  KeySystems,
} from '../../../src/utils/mediakeys-helper';
import HlsMock from '../../mocks/hls.mock';
import {
  playReadyDataUri,
  playReadyKids,
  wrmHeaderV42,
} from '../../mocks/playready';
import type { MediaKeySessionContext } from '../../../src/controller/eme-controller';
import type { EncryptedFragment } from '../../../src/loader/fragment';
import type { MediaAttachedData } from '../../../src/types/events';

use(sinonChai);

type EMEControllerTestable = Omit<EMEController, 'hls' | 'mediaKeySessions'> & {
  hls: HlsMock;
  mediaKeySessions: MediaKeySessionContext[];
  activeKeys: {
    main?: EncryptedFragment;
    audio?: EncryptedFragment;
    previous?: EncryptedFragment[];
  };
  onMediaAttached: (
    event: Events.MEDIA_ATTACHED,
    data: MediaAttachedData,
  ) => void;
  onMediaDetached: () => void;
  onManifestLoading: () => void;
  attemptSetMediaKeys: (
    keySystem: KeySystems,
    mediaKeys: MediaKeys,
  ) => Promise<void>;
  onManifestLoaded: (
    event: Events.MANIFEST_LOADED,
    data: { sessionKeys: LevelKey[] },
  ) => void;
  media: HTMLMediaElement | null;
  keyFormatPromise: Promise<KeySystemFormats> | null;
  getKeyStatuses: (mediaKeySessionContext: MediaKeySessionContext) => {
    [keyId: string]: MediaKeyStatus;
  };
  getKeyStatus: (decryptdata: LevelKey) => MediaKeyStatus | undefined;
};

class MediaMock extends EventEmitter {
  setMediaKeys: sinon.SinonSpy<[mediaKeys: MediaKeys | null], Promise<void>>;
  addEventListener: any;
  removeEventListener: any;
  constructor() {
    super();
    this.setMediaKeys = sinon.spy((mediaKeys: MediaKeys | null) =>
      Promise.resolve(),
    );
    this.addEventListener = this.addListener.bind(this);
    this.removeEventListener = this.removeListener.bind(this);
  }
}

class MediaKeysMock implements MediaKeys {
  createSession(/* sessionType?: MediaKeySessionType */) {
    return new MediaKeySessionMock();
  }
  getStatusForPolicy(/* policy?: MediaKeysPolicy */) {
    // "output-restricted" | "released" | "status-pending" | "usable" | "usable-in-future"
    return Promise.resolve('usable' as MediaKeyStatus);
  }
  setServerCertificate(/* serverCertificate: BufferSource */) {
    return Promise.resolve(true);
  }
}

class MediaKeySessionMock extends EventEmitter implements MediaKeySession {
  addEventListener: any;
  removeEventListener: any;
  private _resolveClose: (reason: MediaKeySessionClosedReason) => void =
    () => {};
  protected _keyStatuses: Map<Uint8Array, string>;
  readonly closed: Promise<MediaKeySessionClosedReason>;
  readonly keyStatuses: MediaKeyStatusMap;
  readonly expiration: number;
  readonly onkeystatuseschange = null; // use add/removeEventListener
  readonly onmessage = null; // use add/removeEventListener
  readonly sessionId: string;

  constructor() {
    super();
    this.addEventListener = this.addListener.bind(this);
    this.removeEventListener = this.removeListener.bind(this);
    this.closed = new Promise((resolve) => {
      this._resolveClose = resolve;
    });
    this.expiration = NaN;
    this.sessionId = '';

    const keyStatuses = (this._keyStatuses = new Map());
    this.keyStatuses = {
      get size() {
        return keyStatuses.size;
      },
      get(keyId) {
        return keyStatuses.get(keyId);
      },
      has(keyId) {
        return keyStatuses.has(keyId);
      },
      forEach(callbackfn, thisArg?) {
        return keyStatuses.forEach(callbackfn, thisArg);
      },
    } as any as MediaKeyStatusMap; // missing entries, keys, and values of Iterable
  }
  dispatchEvent() {
    return true;
  }
  close() {
    this._resolveClose('release-acknoledged' as MediaKeySessionClosedReason);
    return this.closed.then(() => {});
  }
  generateRequest() {
    return Promise.resolve().then(() => {
      this.emit('message', {
        messageType: 'license-request',
        message: new Uint8Array(0),
      });
      this._keyStatuses.set(new Uint8Array(16), 'usable');
      this.emit('keystatuseschange', {});
    });
  }
  load(sessionId: string) {
    return Promise.reject(new Error('not supported'));
  }
  remove() {
    return Promise.resolve();
  }
  update() {
    return Promise.resolve();
  }
}

let emeController: EMEControllerTestable;
let media: MediaMock;
let sinonFakeXMLHttpRequestStatic: sinon.SinonFakeXMLHttpRequestStatic;

const setupEach = function (config) {
  const hls = new HlsMock(config);
  hls.levelController = {
    levels: [
      {
        audioCodec: 'audio/foo',
      },
      {
        videoCodec: 'video/foo',
      },
    ],
  };
  media = new MediaMock();
  emeController = new EMEController(hls as any) as any as EMEControllerTestable;
  sinonFakeXMLHttpRequestStatic = fakeXhr.useFakeXMLHttpRequest();
};

const getParsedLevelKey = (
  uri: string = 'data://key-uri',
  format: string = 'com.apple.streamingkeydelivery',
) => {
  const levelKey = new LevelKey('SAMPLE-AES', uri, format);
  levelKey.keyId = new Uint8Array(16);
  levelKey.pssh = new Uint8Array(16);
  return levelKey;
};

const getEncryptedFrag = (levelKey: LevelKey) => {
  const encryptedFrag = new Fragment(PlaylistLevelType.MAIN, '');
  encryptedFrag.levelkeys = {
    [levelKey.keyFormat]: levelKey,
  };
  encryptedFrag.setKeyFormat(levelKey.keyFormat as KeySystemFormats);
  return encryptedFrag as EncryptedFragment;
};

const drain = () =>
  new Promise<void>((resolve) => self.setTimeout(() => resolve(), 0));

describe('EMEController', function () {
  beforeEach(function () {
    setupEach({});
  });

  afterEach(function () {
    sinonFakeXMLHttpRequestStatic.restore();
  });

  it('should request keysystem access based on key format when `emeEnabled` is true', function () {
    const mediaKeys = new MediaKeysMock();
    const reqMediaKsAccessSpy = sinon.spy(function () {
      return Promise.resolve({
        // Media-keys mock
        keySystem: 'com.apple.fps',
        createMediaKeys: sinon.spy(() => Promise.resolve(mediaKeys)),
      });
    });

    setupEach({
      emeEnabled: true,
      drmSystems: {
        'com.apple.fps': {
          licenseUrl: 'http://noop',
        },
      },
      requestMediaKeySystemAccessFunc: reqMediaKsAccessSpy,
    });

    sinonFakeXMLHttpRequestStatic.onCreate = (
      xhr: sinon.SinonFakeXMLHttpRequest,
    ) => {
      self.setTimeout(() => {
        (xhr as any).response = new Uint8Array();
        xhr.respond(200, {}, '');
      }, 0);
    };

    emeController.onMediaAttached(Events.MEDIA_ATTACHED, {
      media: media as any as HTMLMediaElement,
    });

    expect(media.setMediaKeys).callCount(0);
    expect(reqMediaKsAccessSpy).callCount(0);

    const levelKey = getParsedLevelKey();
    const encryptedFrag = getEncryptedFrag(levelKey);
    const emePromise = emeController.loadKey(encryptedFrag);

    expect(emePromise).to.be.a('Promise');
    return emePromise.finally(() => {
      expect(media.setMediaKeys).callCount(1);
      expect(reqMediaKsAccessSpy).callCount(1);
    });
  });

  it('should request keys with specified robustness options when `emeEnabled` is true', function () {
    const reqMediaKsAccessSpy = sinon.spy(function () {
      return Promise.resolve({
        // Media-keys mock
        keySystem: 'com.apple.fps',
        createMediaKeys: sinon.spy(() =>
          Promise.resolve({
            setServerCertificate: () => Promise.resolve(),
            createSession: () => new MediaKeySessionMock(),
          }),
        ),
      });
    });

    setupEach({
      emeEnabled: true,
      drmSystems: {
        'com.apple.fps': {
          licenseUrl: 'http://noop',
        },
      },
      drmSystemOptions: {
        audioRobustness: 'HW_SECURE_ALL',
        videoRobustness: 'HW_SECURE_ALL',
      },
      requestMediaKeySystemAccessFunc: reqMediaKsAccessSpy,
    });

    sinonFakeXMLHttpRequestStatic.onCreate = (
      xhr: sinon.SinonFakeXMLHttpRequest,
    ) => {
      self.setTimeout(() => {
        (xhr as any).response = new Uint8Array();
        xhr.respond(200, {}, '');
      }, 0);
    };

    emeController.onMediaAttached(Events.MEDIA_ATTACHED, {
      media: media as any as HTMLMediaElement,
    });

    expect(media.setMediaKeys).callCount(0);
    expect(reqMediaKsAccessSpy).callCount(0);

    const levelKey = getParsedLevelKey();
    const encryptedFrag = getEncryptedFrag(levelKey);
    const emePromise = emeController.loadKey(encryptedFrag);

    expect(emePromise).to.be.a('Promise');
    return emePromise.finally(() => {
      expect(reqMediaKsAccessSpy).callCount(1);
      const args = reqMediaKsAccessSpy.getCall(0)
        .args as MediaKeySystemConfiguration[][];
      const baseConfig: MediaKeySystemConfiguration = args[1][0];
      expect(baseConfig.audioCapabilities)
        .to.be.an('array')
        .with.property('0')
        .with.property('robustness', 'HW_SECURE_ALL');
      expect(baseConfig.videoCapabilities)
        .to.be.an('array')
        .with.property('0')
        .with.property('robustness', 'HW_SECURE_ALL');
    });
  });

  it('should ignore "encrypted" events with bad data', function () {
    const reqMediaKsAccessSpy = sinon.spy(function () {
      return Promise.resolve({
        // Media-keys mock
        keySystem: 'com.apple.fps',
        createMediaKeys: sinon.spy(() =>
          Promise.resolve({
            setServerCertificate: () => Promise.resolve(),
            createSession: () => ({
              addEventListener: () => {},
              removeEventListener: () => {},
              generateRequest: () => Promise.reject(new Error('bad data')),
              remove: () => Promise.resolve(),
              update: () => Promise.resolve(),
              keyStatuses: new Map(),
            }),
          }),
        ),
      });
    });

    setupEach({
      emeEnabled: true,
      requestMediaKeySystemAccessFunc: reqMediaKsAccessSpy,
      drmSystems: {
        'com.apple.fps': {
          licenseUrl: '.',
        },
      },
    });

    const badData = {
      initDataType: 'cenc',
      initData: new Uint8Array([
        // box size
        0, 0, 0, 44,
        // "PSSH"
        112, 115, 115, 104,
        // version
        0, 0, 0, 0,
        // Widevine system id
        237, 239, 139, 169, 121, 214, 74, 206, 163, 200, 39, 220, 213, 29, 33,
        237,
        // data size
        0, 0, 0, 12,
        // data (incomplete key)
        0, 0, 0, 0, 0, 0, 0, 0, 240, 0, 186, 0,
      ]).buffer,
    };

    emeController.onMediaAttached(Events.MEDIA_ATTACHED, {
      media: media as any as HTMLMediaElement,
    });

    media.emit('encrypted', badData);

    return emeController
      .selectKeySystemFormat({
        levelkeys: {
          [KeySystemFormats.FAIRPLAY]: {},
          [KeySystemFormats.WIDEVINE]: {},
          [KeySystemFormats.PLAYREADY]: {},
        },
        sn: 0,
        type: 'main',
      } as any)
      .then(() => {
        expect(emeController.activeKeys).to.deep.equal(
          {},
          '`activeKeys` should be an empty dictionary when no playlisty-keys are found',
        );
      });
  });

  it('should exchange keyID and status if keyStatuses forEach callback error', function () {
    class MediaKeySessionMock2 extends MediaKeySessionMock {
      constructor() {
        super();
        this._keyStatuses.set(new Uint8Array(16), 'usable');
      }
    }

    setupEach({
      emeEnabled: true,
      requestMediaKeySystemAccessFunc: sinon.spy(),
      drmSystems: {
        'com.apple.fps': {
          serverCertificateUrl: 'https://example.com/certificate.cer',
        },
      },
    });

    const keySession = new MediaKeySessionMock2();
    const levelKey = getParsedLevelKey();
    const mockMediaKeySessionContext: MediaKeySessionContext = {
      keySystem: KeySystems.FAIRPLAY,
      mediaKeys: new MediaKeysMock(),
      mediaKeysSession: keySession,
      keyRequests: {},
      keyStatuses: {},
      createdFor: { levelKey, reason: 'playlist-key' },
      initialized: false,
    };

    const keyStatuses = emeController.getKeyStatuses(
      mockMediaKeySessionContext,
    );
    expect(keyStatuses)
      .to.have.property('00000000000000000000000000000000')
      .which.equals('usable');
  });

  describe('PlayReady key statuses of a shared multi-KID header', function () {
    const statuses: MediaKeyStatus[] = [
      'usable',
      'usable',
      'output-restricted',
    ];
    const toBytes = (hex: string) =>
      new Uint8Array(hex.match(/../g)!.map((byte) => parseInt(byte, 16)));
    const toGuidBytes = (hex: string) => {
      const bytes = toBytes(hex);
      bytes.set([bytes[3], bytes[2], bytes[1], bytes[0]], 0);
      bytes.set([bytes[5], bytes[4], bytes[7], bytes[6]], 4);
      return bytes;
    };

    [
      { order: 'little-endian GUID', encode: toGuidBytes },
      { order: 'big-endian', encode: toBytes },
    ].forEach(({ order, encode }) => {
      it(`matches each KEYID to its status when the CDM reports ${order} key IDs`, function () {
        const keySession = new MediaKeySessionMock();
        playReadyKids.forEach((kid, i) => {
          (keySession as any)._keyStatuses.set(encode(kid.hex), statuses[i]);
        });
        const uri = playReadyDataUri(
          wrmHeaderV42(playReadyKids.map((kid) => kid.guid)),
        );
        const levelKeys = playReadyKids.map((kid) =>
          new LevelKey(
            'SAMPLE-AES',
            uri,
            KeySystemFormats.PLAYREADY,
            [1],
            null,
            `0x${kid.hex}`,
          ).getDecryptData(0),
        ) as LevelKey[];
        const context: MediaKeySessionContext = {
          keySystem: KeySystems.PLAYREADY,
          mediaKeys: new MediaKeysMock(),
          mediaKeysSession: keySession,
          keyRequests: {},
          keyStatuses: {},
          createdFor: { levelKey: levelKeys[0], reason: 'playlist-key' },
          initialized: true,
        };
        context.keyStatuses = emeController.getKeyStatuses(context);
        emeController.mediaKeySessions.push(context);

        expect(
          levelKeys.map((levelKey) => emeController.getKeyStatus(levelKey)),
        ).to.deep.equal(statuses);
      });
    });
  });

  it('should fetch the server certificate and set it into the session', function () {
    const mediaKeysSetServerCertificateSpy = sinon.spy(() => Promise.resolve());

    const reqMediaKsAccessSpy = sinon.spy(function () {
      return Promise.resolve({
        // Media-keys mock
        keySystem: 'com.apple.fps',
        createMediaKeys: sinon.spy(() =>
          Promise.resolve({
            setServerCertificate: mediaKeysSetServerCertificateSpy,
            createSession: () => new MediaKeySessionMock(),
          }),
        ),
      });
    });

    setupEach({
      emeEnabled: true,
      requestMediaKeySystemAccessFunc: reqMediaKsAccessSpy,
      drmSystems: {
        'com.apple.fps': {
          serverCertificateUrl: 'https://example.com/certificate.cer',
          licenseUrl: 'https://example.com/license',
        },
      },
    });

    sinonFakeXMLHttpRequestStatic.onCreate = (
      xhr: sinon.SinonFakeXMLHttpRequest,
    ) => {
      self.setTimeout(() => {
        xhr.respond(200, {}, 'abcdef');
      }, 0);
    };

    emeController.onMediaAttached(Events.MEDIA_ATTACHED, {
      media: media as any as HTMLMediaElement,
    });

    const levelKey = getParsedLevelKey();
    const encryptedFrag = getEncryptedFrag(levelKey);
    return emeController.loadKey(encryptedFrag).then(() => {
      expect(mediaKeysSetServerCertificateSpy).to.have.been.calledOnce;
      expect(mediaKeysSetServerCertificateSpy).to.have.been.calledWith(
        sinon.match({ byteLength: 6 }),
      );
    });
  });

  it('should fetch the server certificate and trigger update failed error', function () {
    const mediaKeysSetServerCertificateSpy = sinon.spy(() =>
      Promise.reject(new Error('Failed')),
    );

    const reqMediaKsAccessSpy = sinon.spy(function () {
      return Promise.resolve({
        // Media-keys mock
        keySystem: 'com.apple.fps',
        createMediaKeys: sinon.spy(() =>
          Promise.resolve({
            setServerCertificate: mediaKeysSetServerCertificateSpy,
            createSession: () => ({
              addEventListener: () => {},
              removeEventListener: () => {},
              generateRequest: () => Promise.resolve(),
              remove: () => Promise.resolve(),
              update: () => Promise.resolve(),
              keyStatuses: new Map(),
            }),
          }),
        ),
      });
    });

    setupEach({
      emeEnabled: true,
      requestMediaKeySystemAccessFunc: reqMediaKsAccessSpy,
      drmSystems: {
        'com.apple.fps': {
          serverCertificateUrl: 'https://example.com/certificate.cer',
        },
      },
    });

    let xhrInstance;
    sinonFakeXMLHttpRequestStatic.onCreate = (
      xhr: sinon.SinonFakeXMLHttpRequest,
    ) => {
      xhrInstance = xhr;
      self.setTimeout(() => {
        (xhr as any).response = new Uint8Array();
        xhr.respond(200, {}, '');
      }, 0);
    };

    const levelKey = getParsedLevelKey();
    levelKey.pssh = null;
    const encryptedFrag = getEncryptedFrag(levelKey);

    emeController.onMediaAttached(Events.MEDIA_ATTACHED, {
      media: media as any as HTMLMediaElement,
    });

    emeController
      .loadKey(encryptedFrag)
      .catch(() => {})
      .finally(() => {
        expect(mediaKeysSetServerCertificateSpy).to.have.been.calledOnce;
        expect((mediaKeysSetServerCertificateSpy.args[0] as any)[0]).to.equal(
          xhrInstance.response,
        );

        expect(emeController.hls.trigger).to.have.been.calledOnce;
        expect(emeController.hls.trigger.args[0][1].details).to.equal(
          ErrorDetails.KEY_SYSTEM_SERVER_CERTIFICATE_UPDATE_FAILED,
        );
      });
  });

  it('should fetch the server certificate and trigger request failed error', function () {
    const reqMediaKsAccessSpy = sinon.spy(function () {
      return Promise.resolve({
        // Media-keys mock
        keySystem: 'com.apple.fps',
        createMediaKeys: sinon.spy(() =>
          Promise.resolve({
            createSession: () => ({
              addEventListener: () => {},
              removeEventListener: () => {},
              generateRequest: () => Promise.resolve(),
              remove: () => Promise.resolve(),
              update: () => Promise.resolve(),
              keyStatuses: new Map(),
            }),
          }),
        ),
      });
    });

    setupEach({
      emeEnabled: true,
      requestMediaKeySystemAccessFunc: reqMediaKsAccessSpy,
      drmSystems: {
        'com.apple.fps': {
          serverCertificateUrl: 'https://example.com/certificate.cer',
        },
      },
    });

    sinonFakeXMLHttpRequestStatic.onCreate = (
      xhr: sinon.SinonFakeXMLHttpRequest,
    ) => {
      self.setTimeout(() => {
        xhr.status = 400;
        xhr.error();
      }, 0);
    };

    const levelKey = getParsedLevelKey();
    levelKey.pssh = null;
    const encryptedFrag = getEncryptedFrag(levelKey);

    emeController.onMediaAttached(Events.MEDIA_ATTACHED, {
      media: media as any as HTMLMediaElement,
    });
    emeController
      .loadKey(encryptedFrag)
      .catch(() => {})
      .finally(() => {
        expect(emeController.hls.trigger).to.have.been.calledOnce;
        expect(emeController.hls.trigger.args[0][1].details).to.equal(
          ErrorDetails.KEY_SYSTEM_SERVER_CERTIFICATE_REQUEST_FAILED,
        );
      });
  });

  it('should reject pending session-key key-system selection with invalid state when destroyed', function () {
    let resolveKeySystemAccess!: (value: MediaKeySystemAccess) => void;
    const keySystemAccessPromise = new Promise<MediaKeySystemAccess>(
      (resolve) => {
        resolveKeySystemAccess = resolve;
      },
    );
    const createMediaKeysSpy = sinon.spy(() =>
      Promise.resolve(new MediaKeysMock()),
    );
    const reqMediaKsAccessSpy = sinon.spy(() => keySystemAccessPromise);

    setupEach({
      emeEnabled: true,
      requestMediaKeySystemAccessFunc: reqMediaKsAccessSpy,
      drmSystems: {
        'com.apple.fps': {},
      },
    });

    const levelKey = getParsedLevelKey();

    emeController.onManifestLoaded(Events.MANIFEST_LOADED, {
      sessionKeys: [levelKey],
    });

    const keyFormatPromise = emeController.keyFormatPromise;
    if (!keyFormatPromise) {
      throw new Error('Expected pending key-system selection');
    }

    emeController.destroy();
    const mediaKeySystemAccess: MediaKeySystemAccess = {
      keySystem: KeySystems.FAIRPLAY,
      createMediaKeys: createMediaKeysSpy,
      getConfiguration: () => ({}),
    };
    resolveKeySystemAccess(mediaKeySystemAccess);

    return keyFormatPromise.then(
      () => {
        throw new Error('Expected key-system selection to reject');
      },
      (error) => {
        expect(error).to.be.instanceOf(Error);
        expect(error.message).to.equal('invalid state');
        expect(createMediaKeysSpy).not.to.have.been.called;
      },
    );
  });

  it('should handle unused session-key key-system selection rejections', function () {
    let rejectKeySystemAccess!: (error: Error) => void;
    const keySystemAccessPromise = new Promise<MediaKeySystemAccess>(
      (resolve, reject) => {
        rejectKeySystemAccess = reject;
      },
    );
    let unhandledRejection: PromiseRejectionEvent | null = null;
    const onUnhandledRejection = (event: PromiseRejectionEvent) => {
      unhandledRejection = event;
      event.preventDefault();
    };

    self.addEventListener('unhandledrejection', onUnhandledRejection);

    setupEach({
      emeEnabled: true,
      requestMediaKeySystemAccessFunc: () => keySystemAccessPromise,
      drmSystems: {
        'com.apple.fps': {},
      },
    });

    emeController.onManifestLoaded(Events.MANIFEST_LOADED, {
      sessionKeys: [getParsedLevelKey()],
    });

    const keyFormatPromise = emeController.keyFormatPromise;
    if (!keyFormatPromise) {
      throw new Error('Expected key-system selection promise');
    }

    rejectKeySystemAccess(new Error('key-system access failed'));

    return new Promise<void>((resolve) => {
      self.setTimeout(resolve, 0);
    })
      .then(() => {
        expect(unhandledRejection).to.equal(null);
        expect(emeController.hls.trigger).not.to.have.been.called;
        return keyFormatPromise.then(
          () => {
            throw new Error('Expected key-system selection to reject');
          },
          (error) => {
            expect(error).to.be.instanceOf(Error);
            expect(error.message).to.equal('key-system access failed');
          },
        );
      })
      .finally(() => {
        self.removeEventListener('unhandledrejection', onUnhandledRejection);
      });
  });

  it('should remove media property  when media is detached', function () {
    const reqMediaKsAccessSpy = sinon.spy(function () {
      return Promise.resolve({
        // Media-keys mock
        keySystem: 'com.apple.fps',
        createMediaKeys: sinon.spy(() =>
          Promise.resolve({
            setServerCertificate: () => Promise.resolve(),
            createSession: () => ({
              addEventListener: () => {},
              removeEventListener: () => {},
              generateRequest: () => Promise.resolve(),
              remove: () => Promise.resolve(),
              update: () => Promise.resolve(),
              keyStatuses: new Map(),
            }),
          }),
        ),
      });
    });

    setupEach({
      emeEnabled: true,
      requestMediaKeySystemAccessFunc: reqMediaKsAccessSpy,
    });

    emeController.onMediaAttached(Events.MEDIA_ATTACHED, {
      media: media as any as HTMLMediaElement,
    });

    const keySession = new MediaKeySessionMock();
    const levelKey = getParsedLevelKey();
    const mockMediaKeySessionContext: MediaKeySessionContext = {
      keySystem: KeySystems.FAIRPLAY,
      mediaKeys: new MediaKeysMock(),
      mediaKeysSession: keySession,
      keyRequests: {},
      keyStatuses: {},
      createdFor: { levelKey, reason: 'playlist-key' },
      initialized: false,
    };

    emeController.mediaKeySessions = [mockMediaKeySessionContext];
    emeController.destroy();

    expect(emeController.media).to.equal(null);
  });

  it('should close all media key sessions and remove media keys when call destroy', function () {
    const reqMediaKsAccessSpy = sinon.spy(function () {
      return Promise.resolve({
        // Media-keys mock
        keySystem: 'com.apple.fps',
        createMediaKeys: sinon.spy(() =>
          Promise.resolve({
            setServerCertificate: () => Promise.resolve(),
            createSession: () => ({
              addEventListener: () => {},
              removeEventListener: () => {},
              generateRequest: () => Promise.resolve(),
              remove: () => Promise.resolve(),
              update: () => Promise.resolve(),
              keyStatuses: new Map(),
            }),
          }),
        ),
      });
    });

    setupEach({
      emeEnabled: true,
      requestMediaKeySystemAccessFunc: reqMediaKsAccessSpy,
    });

    emeController.onMediaAttached(Events.MEDIA_ATTACHED, {
      media: media as any as HTMLMediaElement,
    });

    const keySession = new MediaKeySessionMock();
    const levelKey = getParsedLevelKey();
    const mockMediaKeySessionContext: MediaKeySessionContext = {
      keySystem: KeySystems.FAIRPLAY,
      mediaKeys: new MediaKeysMock(),
      mediaKeysSession: keySession,
      keyRequests: {},
      keyStatuses: {},
      createdFor: { levelKey, reason: 'playlist-key' },
      initialized: false,
    };
    const keySessionCloseSpy = sinon.spy(keySession, 'close');

    emeController.mediaKeySessions = [mockMediaKeySessionContext];
    emeController.destroy();

    expect(EMEController.CDMCleanupPromise).to.be.a('Promise');
    if (!EMEController.CDMCleanupPromise) {
      return;
    }
    return EMEController.CDMCleanupPromise.then(() => {
      expect(keySessionCloseSpy).callCount(1);
      expect(emeController.mediaKeySessions.length).to.equal(0);
      expect(media.setMediaKeys).calledWith(null);
    });
  });

  it('should remove all media key sessions and remove all media key sessions when call destroy with persistent-license session type', function () {
    const reqMediaKsAccessSpy = sinon.spy(function () {
      return Promise.resolve({
        // Media-keys mock
        keySystem: 'com.apple.fps',
        createMediaKeys: sinon.spy(() =>
          Promise.resolve({
            setServerCertificate: () => Promise.resolve(),
            createSession: () => ({
              addEventListener: () => {},
              removeEventListener: () => {},
              generateRequest: () => Promise.resolve(),
              remove: () => Promise.resolve(),
              update: () => Promise.resolve(),
              keyStatuses: new Map(),
            }),
          }),
        ),
      });
    });

    setupEach({
      emeEnabled: true,
      requestMediaKeySystemAccessFunc: reqMediaKsAccessSpy,
      drmSystemOptions: {
        sessionType: 'persistent-license',
      },
    });

    emeController.onMediaAttached(Events.MEDIA_ATTACHED, {
      media: media as any as HTMLMediaElement,
    });

    const keySession = new MediaKeySessionMock();
    const levelKey = getParsedLevelKey();
    const mockMediaKeySessionContext: MediaKeySessionContext = {
      keySystem: KeySystems.FAIRPLAY,
      mediaKeys: new MediaKeysMock(),
      mediaKeysSession: keySession,
      keyRequests: {},
      keyStatuses: {},
      createdFor: { levelKey, reason: 'playlist-key' },
      initialized: false,
    };
    const keySessionCloseSpy = sinon.spy(keySession, 'close');

    emeController.mediaKeySessions = [mockMediaKeySessionContext];
    emeController.destroy();

    expect(EMEController.CDMCleanupPromise).to.be.a('Promise');
    if (!EMEController.CDMCleanupPromise) {
      return;
    }
    return EMEController.CDMCleanupPromise.then(() => {
      expect(keySessionCloseSpy).callCount(1);
      expect(emeController.mediaKeySessions.length).to.equal(0);
    });
  });

  describe('reusing MediaKeys across loadSource (#8092 - Not for FPS)', function () {
    let reqMediaKsAccessSpy: sinon.SinonSpy;

    beforeEach(function () {
      reqMediaKsAccessSpy = sinon.spy(() =>
        Promise.resolve({
          keySystem: 'com.widevine.alpha',
          createMediaKeys: () => Promise.resolve(new MediaKeysMock()),
        }),
      );
      setupEach({
        emeEnabled: true,
        drmSystems: { 'com.widevine.alpha': { licenseUrl: 'http://noop' } },
        requestMediaKeySystemAccessFunc: reqMediaKsAccessSpy,
      });
      sinonFakeXMLHttpRequestStatic.onCreate = (xhr) => {
        self.setTimeout(() => {
          // Sessions closed on MANIFEST_LOADING abort their license requests
          if ((xhr as any).aborted) {
            return;
          }
          (xhr as any).response = new Uint8Array();
          xhr.respond(200, {}, '');
        }, 0);
      };
      // Chrome cannot remove or replace MediaKeys that are in use
      media.setMediaKeys = sinon.spy((keys: MediaKeys | null) => {
        const attachedKeys = (media as any).mediaKeys;
        if (attachedKeys && keys && attachedKeys !== keys) {
          return Promise.reject(new Error('InvalidStateError'));
        }
        (media as any).mediaKeys = keys;
        return Promise.resolve();
      });
      emeController.hls.media = media;
      emeController.onMediaAttached(Events.MEDIA_ATTACHED, {
        media: media as any as HTMLMediaElement,
      });
    });

    it('reuses MediaKeys when MANIFEST_LOADING fires with media attached (Widevine)', async function () {
      await emeController.loadKey(
        getEncryptedFrag(
          getParsedLevelKey(
            'data://key-uri',
            'urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed',
          ),
        ),
      );
      // loadSource with the same url and nothing buffered keeps media attached
      emeController.onManifestLoading();
      await emeController.loadKey(
        getEncryptedFrag(
          getParsedLevelKey(
            'data://key-uri-2',
            'urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed',
          ),
        ),
      );

      expect(reqMediaKsAccessSpy).callCount(1);
      expect(media.setMediaKeys).callCount(1);
    });

    it('reuses MediaKeys when media is re-attached before MANIFEST_LOADING (Widevine)', async function () {
      await emeController.loadKey(
        getEncryptedFrag(
          getParsedLevelKey(
            'data://key-uri',
            'urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed',
          ),
        ),
      );
      // loadSource with a source loaded detaches and re-attaches media before MANIFEST_LOADING
      emeController.onMediaDetached();
      emeController.onManifestLoading();
      emeController.onMediaAttached(Events.MEDIA_ATTACHED, {
        media: media as any as HTMLMediaElement,
      });
      await emeController.loadKey(
        getEncryptedFrag(
          getParsedLevelKey(
            'data://key-uri-2',
            'urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed',
          ),
        ),
      );

      expect(reqMediaKsAccessSpy).callCount(1);
      expect(media.setMediaKeys).callCount(1);
    });

    it('Does not resuse MediaKeys when MANIFEST_LOADING fires with media attached with FairPlay Streaming', async function () {
      await emeController.loadKey(
        getEncryptedFrag(getParsedLevelKey('data://key-uri')),
      );
      // loadSource with the same url and nothing buffered keeps media attached
      emeController.onManifestLoading();
      await emeController.loadKey(
        getEncryptedFrag(getParsedLevelKey('data://key-uri-2')),
      );

      expect(reqMediaKsAccessSpy).callCount(2);
      expect(media.setMediaKeys).to.have.been.calledWith(null);
      expect(media.setMediaKeys).callCount(3);
    });
  });

  it('should wait for media keys to be cleared before setting new MediaKeys', async function () {
    setupEach({ emeEnabled: true });
    let resolveClear!: () => void;
    const setMediaKeys = sinon.spy((keys: MediaKeys | null) =>
      keys
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            resolveClear = resolve;
          }),
    );
    media.setMediaKeys = setMediaKeys;
    emeController.onMediaAttached(Events.MEDIA_ATTACHED, {
      media: media as any as HTMLMediaElement,
    });

    await emeController.attemptSetMediaKeys(
      KeySystems.WIDEVINE,
      new MediaKeysMock(),
    );
    // Load a source that does not reuse the attached MediaKeys
    emeController.onManifestLoading();
    const newMediaKeys = new MediaKeysMock();
    const attached = emeController.attemptSetMediaKeys(
      KeySystems.WIDEVINE,
      newMediaKeys,
    );
    await drain();
    const callCountBeforeCleared = setMediaKeys.callCount;
    // Resolve before asserting so CDMCleanupPromise does not block other tests
    resolveClear();
    await attached;

    expect(callCountBeforeCleared).to.equal(2);
    expect(setMediaKeys).callCount(3);
    expect(setMediaKeys.args[1][0]).to.equal(null);
    expect(setMediaKeys.args[2][0]).to.equal(newMediaKeys);
  });

  it('should set MediaKeys after a previous setMediaKeys call was rejected', async function () {
    setupEach({ emeEnabled: true });
    const setMediaKeys = sinon.stub<[MediaKeys | null], Promise<void>>();
    setMediaKeys.onFirstCall().rejects(new Error('InvalidStateError'));
    setMediaKeys.resolves();
    media.setMediaKeys = setMediaKeys;
    emeController.onMediaAttached(Events.MEDIA_ATTACHED, {
      media: media as any as HTMLMediaElement,
    });
    const attempt = (mediaKeys: MediaKeys) =>
      (emeController as any).attemptSetMediaKeys(
        KeySystems.WIDEVINE,
        mediaKeys,
      );

    await attempt(new MediaKeysMock()).catch(() => {});
    await attempt(new MediaKeysMock());

    expect(setMediaKeys).callCount(2);
  });

  it('should set MediaKeys queued behind a setMediaKeys call that is rejected', async function () {
    setupEach({ emeEnabled: true });
    let rejectFirst!: (error: Error) => void;
    const setMediaKeys = sinon.stub<[MediaKeys | null], Promise<void>>();
    setMediaKeys.onFirstCall().returns(
      new Promise<void>((resolve, reject) => {
        rejectFirst = reject;
      }),
    );
    setMediaKeys.resolves();
    media.setMediaKeys = setMediaKeys;
    emeController.onMediaAttached(Events.MEDIA_ATTACHED, {
      media: media as any as HTMLMediaElement,
    });

    const first = emeController.attemptSetMediaKeys(
      KeySystems.WIDEVINE,
      new MediaKeysMock(),
    );
    const second = emeController.attemptSetMediaKeys(
      KeySystems.WIDEVINE,
      new MediaKeysMock(),
    );
    await drain();
    rejectFirst(new Error('InvalidStateError'));
    await first.catch(() => {});
    await second;

    expect(setMediaKeys).callCount(2);
  });

  describe('serialized key-session setup (#7796)', function () {
    class DeferredMediaKeySessionMock extends MediaKeySessionMock {
      generateRequest() {
        this.emit('message', {
          messageType: 'license-request',
          message: new Uint8Array(0),
        });
        // Do not auto-publish key statuses — tests drive timing manually.
        return Promise.resolve();
      }

      publishKeyStatus(keyId: Uint8Array<ArrayBuffer> = new Uint8Array(16)) {
        this._keyStatuses.set(keyId, 'usable');
        this.emit('keystatuseschange', {});
      }

      publishKeyStatuses(statuses: [Uint8Array, MediaKeyStatus][]) {
        statuses.forEach(([keyId, status]) =>
          this._keyStatuses.set(keyId, status),
        );
        this.emit('keystatuseschange', {});
      }
    }

    const buildKsAccessSpy = (
      sessions: DeferredMediaKeySessionMock[],
      keySystem: string = 'com.apple.fps',
    ) => {
      const createSessionSpy = sinon.spy(() => {
        const session = new DeferredMediaKeySessionMock();
        sessions.push(session);
        return session;
      });
      const reqMediaKsAccessSpy = sinon.spy(function () {
        return Promise.resolve({
          keySystem,
          createMediaKeys: sinon.spy(() =>
            Promise.resolve({
              setServerCertificate: () => Promise.resolve(),
              createSession: createSessionSpy,
            }),
          ),
        });
      });
      return { reqMediaKsAccessSpy, createSessionSpy };
    };

    const respondToXhrEmpty = () => {
      sinonFakeXMLHttpRequestStatic.onCreate = (
        xhr: sinon.SinonFakeXMLHttpRequest,
      ) => {
        self.setTimeout(() => {
          (xhr as any).response = new Uint8Array();
          xhr.respond(200, {}, '');
        }, 0);
      };
    };

    it('blocks concurrent loadKey for the same URI on a single session', function () {
      const sessions: DeferredMediaKeySessionMock[] = [];
      const { reqMediaKsAccessSpy, createSessionSpy } =
        buildKsAccessSpy(sessions);
      setupEach({
        emeEnabled: true,
        drmSystems: { 'com.apple.fps': { licenseUrl: 'http://noop' } },
        requestMediaKeySystemAccessFunc: reqMediaKsAccessSpy,
      });
      respondToXhrEmpty();
      emeController.onMediaAttached(Events.MEDIA_ATTACHED, {
        media: media as any as HTMLMediaElement,
      });

      const levelKey = getParsedLevelKey();
      const pA = emeController.loadKey(getEncryptedFrag(levelKey));
      const pB = emeController.loadKey(getEncryptedFrag(levelKey));

      return drain()
        .then(() => {
          expect(createSessionSpy).callCount(1);
          sessions[0].publishKeyStatus();
          return Promise.all([pA, pB]);
        })
        .then(() => {
          expect(createSessionSpy).callCount(1);
          expect(emeController.mediaKeySessions.length).to.equal(1);
        });
    });

    it('creates distinct concurrent sessions for distinct URIs', function () {
      const sessions: DeferredMediaKeySessionMock[] = [];
      const { reqMediaKsAccessSpy, createSessionSpy } =
        buildKsAccessSpy(sessions);
      setupEach({
        emeEnabled: true,
        drmSystems: { 'com.apple.fps': { licenseUrl: 'http://noop' } },
        requestMediaKeySystemAccessFunc: reqMediaKsAccessSpy,
      });
      respondToXhrEmpty();
      emeController.onMediaAttached(Events.MEDIA_ATTACHED, {
        media: media as any as HTMLMediaElement,
      });

      // Distinct keyIds mirror real HLS where different key URIs map to
      // different keys. Distinct URIs do not block each other — FPS in
      // particular relies on parallel session setup.
      const keyA = getParsedLevelKey('data://key-uri-A');
      keyA.keyId = new Uint8Array(16).fill(0xa1);
      const keyB = getParsedLevelKey('data://key-uri-B');
      keyB.keyId = new Uint8Array(16).fill(0xb2);
      const fragA = getEncryptedFrag(keyA);
      const fragB = getEncryptedFrag(keyB);

      const pA = emeController.loadKey(fragA);
      const pB = emeController.loadKey(fragB);

      return drain()
        .then(() => {
          // Distinct URIs run in parallel — each gets its own session.
          expect(createSessionSpy).callCount(2);
          sessions[0].publishKeyStatus(keyA.keyId!);
          sessions[1].publishKeyStatus(keyB.keyId!);
          return Promise.all([pA, pB]);
        })
        .then(() => {
          expect(emeController.mediaKeySessions.length).to.equal(2);
        });
    });

    it('shares one PlayReady session across KEYIDs of a shared multi-KID header', function () {
      const sessions: DeferredMediaKeySessionMock[] = [];
      const createSessionSpy = sinon.spy(() => {
        const session = new DeferredMediaKeySessionMock();
        sessions.push(session);
        return session;
      });
      const reqMediaKsAccessSpy = sinon.spy(function () {
        return Promise.resolve({
          keySystem: 'com.microsoft.playready',
          createMediaKeys: sinon.spy(() =>
            Promise.resolve({
              setServerCertificate: () => Promise.resolve(),
              createSession: createSessionSpy,
            }),
          ),
        });
      });
      setupEach({
        emeEnabled: true,
        drmSystems: {
          'com.microsoft.playready': { licenseUrl: 'http://noop' },
        },
        requestMediaKeySystemAccessFunc: reqMediaKsAccessSpy,
      });
      let licenseRequests = 0;
      sinonFakeXMLHttpRequestStatic.onCreate = (
        xhr: sinon.SinonFakeXMLHttpRequest,
      ) => {
        licenseRequests++;
        self.setTimeout(() => {
          (xhr as any).response = new Uint8Array();
          xhr.respond(200, {}, '');
        }, 0);
      };
      emeController.onMediaAttached(Events.MEDIA_ATTACHED, {
        media: media as any as HTMLMediaElement,
      });

      const uri = playReadyDataUri(
        wrmHeaderV42(playReadyKids.map((kid) => kid.guid)),
      );
      const loads = playReadyKids.map((kid) =>
        emeController.loadKey(
          getEncryptedFrag(
            new LevelKey(
              'SAMPLE-AES',
              uri,
              KeySystemFormats.PLAYREADY,
              [1],
              null,
              `0x${kid.hex}`,
            ),
          ),
        ),
      );

      return drain()
        .then(() => drain())
        .then(() => {
          expect(createSessionSpy).callCount(1);
          playReadyKids.forEach((kid) => {
            const guidBytes = new Uint8Array(
              hexToArrayBuffer(kid.hex),
            ) as Uint8Array<ArrayBuffer>;
            changeEndianness(guidBytes);
            sessions[0].publishKeyStatus(guidBytes);
          });
          return Promise.all(loads);
        })
        .then((levelKeys) => {
          expect(levelKeys.map((key) => arrayToHex(key.keyId!))).to.deep.equal(
            playReadyKids.map((kid) => kid.hex),
          );
          expect(createSessionSpy).callCount(1);
          expect(licenseRequests).to.equal(1);
          expect(emeController.mediaKeySessions.length).to.equal(1);
        });
    });

    it('does not orphan blocked callers when the first session setup fails', function () {
      const sessions: DeferredMediaKeySessionMock[] = [];
      const createSessionSpy = sinon.spy(() => {
        const session = new DeferredMediaKeySessionMock();
        if (sessions.length === 0) {
          (session as any).generateRequest = () =>
            Promise.reject(new Error('first session failed'));
        }
        sessions.push(session);
        return session;
      });
      const reqMediaKsAccessSpy = sinon.spy(function () {
        return Promise.resolve({
          keySystem: 'com.apple.fps',
          createMediaKeys: sinon.spy(() =>
            Promise.resolve({
              setServerCertificate: () => Promise.resolve(),
              createSession: createSessionSpy,
            }),
          ),
        });
      });
      setupEach({
        emeEnabled: true,
        drmSystems: { 'com.apple.fps': { licenseUrl: 'http://noop' } },
        requestMediaKeySystemAccessFunc: reqMediaKsAccessSpy,
      });
      respondToXhrEmpty();
      emeController.onMediaAttached(Events.MEDIA_ATTACHED, {
        media: media as any as HTMLMediaElement,
      });

      const levelKey = getParsedLevelKey();
      const pA = emeController
        .loadKey(getEncryptedFrag(levelKey))
        .catch(() => undefined);
      const pB = emeController.loadKey(getEncryptedFrag(levelKey));

      return drain()
        .then(() => drain())
        .then(() => {
          // After A's failure, B should drive a fresh session creation.
          expect(createSessionSpy.callCount).to.be.at.least(1);
          if (sessions.length >= 2) {
            sessions[1].publishKeyStatus();
          }
          return Promise.all([pA, pB]);
        })
        .then(() => {
          expect(createSessionSpy.callCount).to.be.at.least(2);
          expect(emeController.mediaKeySessions.length).to.equal(1);
        });
    });

    describe('serializeKeySessions', function () {
      const setupSerialized = (
        sessions: DeferredMediaKeySessionMock[],
        keySystem: KeySystems,
        serializeKeySessions: boolean,
      ) => {
        const { reqMediaKsAccessSpy, createSessionSpy } = buildKsAccessSpy(
          sessions,
          keySystem,
        );
        setupEach({
          emeEnabled: true,
          drmSystems: {
            [keySystem]: { licenseUrl: 'http://noop', serializeKeySessions },
          },
          requestMediaKeySystemAccessFunc: reqMediaKsAccessSpy,
        });
        respondToXhrEmpty();
        emeController.onMediaAttached(Events.MEDIA_ATTACHED, {
          media: media as any as HTMLMediaElement,
        });
        return createSessionSpy;
      };

      const getKeys = (format: KeySystemFormats) => {
        const keyA = getParsedLevelKey('data://key-uri-A', format);
        keyA.keyId = new Uint8Array(16).fill(0xa1);
        const keyB = getParsedLevelKey('data://key-uri-B', format);
        keyB.keyId = new Uint8Array(16).fill(0xb2);
        return { keyA, keyB };
      };

      it('reuses the first session for a distinct URI whose key is in its license', function () {
        const sessions: DeferredMediaKeySessionMock[] = [];
        const createSessionSpy = setupSerialized(
          sessions,
          KeySystems.WIDEVINE,
          true,
        );
        const { keyA, keyB } = getKeys(KeySystemFormats.WIDEVINE);
        const pA = emeController.loadKey(getEncryptedFrag(keyA));
        const pB = emeController.loadKey(getEncryptedFrag(keyB));

        return drain()
          .then(() => {
            expect(createSessionSpy).callCount(1);
            sessions[0].publishKeyStatuses([
              [keyA.keyId!, 'usable'],
              [keyB.keyId!, 'usable'],
            ]);
            return Promise.all([pA, pB]);
          })
          .then(() => {
            expect(createSessionSpy).callCount(1);
            expect(emeController.mediaKeySessions.length).to.equal(1);
          });
      });

      it('requests a license for a distinct URI after the first setup when its key is missing', function () {
        const sessions: DeferredMediaKeySessionMock[] = [];
        const createSessionSpy = setupSerialized(
          sessions,
          KeySystems.WIDEVINE,
          true,
        );
        const { keyA, keyB } = getKeys(KeySystemFormats.WIDEVINE);
        const pA = emeController.loadKey(getEncryptedFrag(keyA));
        const pB = emeController.loadKey(getEncryptedFrag(keyB));

        return drain()
          .then(() => {
            expect(createSessionSpy).callCount(1);
            sessions[0].publishKeyStatus(keyA.keyId!);
            return pA;
          })
          .then(() => drain())
          .then(() => {
            expect(createSessionSpy).callCount(2);
            sessions[1].publishKeyStatus(keyB.keyId!);
            return pB;
          })
          .then(() => {
            expect(emeController.mediaKeySessions.length).to.equal(2);
          });
      });

      it('reuses the first session when its own key has an internal-error status and the other key is usable', function () {
        const sessions: DeferredMediaKeySessionMock[] = [];
        const createSessionSpy = setupSerialized(
          sessions,
          KeySystems.WIDEVINE,
          true,
        );
        const { keyA, keyB } = getKeys(KeySystemFormats.WIDEVINE);
        const pA = emeController.loadKey(getEncryptedFrag(keyA));
        const pB = emeController.loadKey(getEncryptedFrag(keyB));

        return drain()
          .then(() => {
            expect(createSessionSpy).callCount(1);
            sessions[0].publishKeyStatuses([
              [keyA.keyId!, 'internal-error'],
              [keyB.keyId!, 'usable'],
            ]);
            return pB;
          })
          .then(() => {
            expect(createSessionSpy).callCount(1);
            expect(emeController.mediaKeySessions.length).to.equal(1);
            return pA.then(
              () => expect.fail('key A should be rejected'),
              (error) => {
                expect(error.data.details).to.equal(
                  ErrorDetails.KEY_SYSTEM_STATUS_INTERNAL_ERROR,
                );
                expect(error.data.fatal).to.be.false;
              },
            );
          });
      });

      it('rejects a distinct URI key restricted in the first license without requesting it', function () {
        const sessions: DeferredMediaKeySessionMock[] = [];
        const createSessionSpy = setupSerialized(
          sessions,
          KeySystems.WIDEVINE,
          true,
        );
        const { keyA, keyB } = getKeys(KeySystemFormats.WIDEVINE);
        const fragB = getEncryptedFrag(keyB);
        const pA = emeController.loadKey(getEncryptedFrag(keyA));
        const pB = emeController.loadKey(fragB).then(
          () => expect.fail('key B should be rejected'),
          (error) => error,
        );

        return drain()
          .then(() => {
            sessions[0].publishKeyStatuses([
              [keyA.keyId!, 'usable'],
              [keyB.keyId!, 'output-restricted'],
            ]);
            return Promise.all([pA, pB]);
          })
          .then(([, error]) => {
            expect(error.data.details).to.equal(
              ErrorDetails.KEY_SYSTEM_STATUS_OUTPUT_RESTRICTED,
            );
            expect(error.data.fatal).to.be.false;
            expect(error.data.frag).to.equal(fragB);
            expect(createSessionSpy).callCount(1);
          });
      });

      it('rejects a distinct URI key missing from both the first license and its own', function () {
        const clock = sinon.useFakeTimers({
          toFake: ['setTimeout', 'clearTimeout', 'performance'],
        });
        const sessions: DeferredMediaKeySessionMock[] = [];
        const createSessionSpy = setupSerialized(
          sessions,
          KeySystems.WIDEVINE,
          true,
        );
        const { keyA, keyB } = getKeys(KeySystemFormats.WIDEVINE);
        const fragB = getEncryptedFrag(keyB);
        const pA = emeController.loadKey(getEncryptedFrag(keyA));
        const pB = emeController.loadKey(fragB).then(
          () => expect.fail('key B should be rejected'),
          (error) => error,
        );

        return clock
          .tickAsync(0)
          .then(() => {
            sessions[0].publishKeyStatuses([[keyA.keyId!, 'usable']]);
            return pA;
          })
          .then(() => clock.tickAsync(0))
          .then(() => {
            expect(createSessionSpy).callCount(2);
            sessions[1].publishKeyStatuses([[keyA.keyId!, 'usable']]);
            return clock.tickAsync(1000);
          })
          .then(() => pB)
          .then((error) => {
            expect(error.data.details).to.equal(
              ErrorDetails.KEY_SYSTEM_KEY_NOT_IN_LICENSE,
            );
            expect(error.data.fatal).to.be.false;
            expect(error.data.frag).to.equal(fragB);
            expect(createSessionSpy).callCount(2);
          })
          .finally(() => clock.restore());
      });

      it('sets up sessions for distinct URIs in parallel when not enabled', function () {
        const sessions: DeferredMediaKeySessionMock[] = [];
        const createSessionSpy = setupSerialized(
          sessions,
          KeySystems.WIDEVINE,
          false,
        );
        const { keyA, keyB } = getKeys(KeySystemFormats.WIDEVINE);
        const pA = emeController.loadKey(getEncryptedFrag(keyA));
        const pB = emeController.loadKey(getEncryptedFrag(keyB));

        return drain()
          .then(() => {
            expect(createSessionSpy).callCount(2);
            sessions[0].publishKeyStatus(keyA.keyId!);
            sessions[1].publishKeyStatus(keyB.keyId!);
            return Promise.all([pA, pB]);
          })
          .then(() => {
            expect(emeController.mediaKeySessions.length).to.equal(2);
          });
      });

      it('is not applied to FairPlay', function () {
        const sessions: DeferredMediaKeySessionMock[] = [];
        const createSessionSpy = setupSerialized(
          sessions,
          KeySystems.FAIRPLAY,
          true,
        );
        const { keyA, keyB } = getKeys(KeySystemFormats.FAIRPLAY);
        const pA = emeController.loadKey(getEncryptedFrag(keyA));
        const pB = emeController.loadKey(getEncryptedFrag(keyB));

        return drain()
          .then(() => {
            expect(createSessionSpy).callCount(2);
            sessions[0].publishKeyStatus(keyA.keyId!);
            sessions[1].publishKeyStatus(keyB.keyId!);
            return Promise.all([pA, pB]);
          })
          .then(() => {
            expect(emeController.mediaKeySessions.length).to.equal(2);
          });
      });
    });
  });

  describe('setting MediaKeys while media is detached', function () {
    it('sets MediaKeys on attach when the same MediaKeys are requested again while waiting', function () {
      setupEach({ emeEnabled: true });
      const mediaKeys = new MediaKeysMock();
      const first = emeController.attemptSetMediaKeys(
        KeySystems.FAIRPLAY,
        mediaKeys,
      );

      return drain().then(() => {
        // e.g. a second key load while an interstitial has the media element
        const second = emeController.attemptSetMediaKeys(
          KeySystems.FAIRPLAY,
          mediaKeys,
        );
        expect(media.setMediaKeys).callCount(0);
        emeController.onMediaAttached(Events.MEDIA_ATTACHED, {
          media: media as any as HTMLMediaElement,
        });
        expect(media.setMediaKeys).callCount(1);
        expect(media.setMediaKeys).calledWith(mediaKeys);
        return Promise.all([first, second]);
      });
    });

    it('sets MediaKeys on attach when different MediaKeys are requested while waiting', async function () {
      setupEach({ emeEnabled: true });
      const first = emeController.attemptSetMediaKeys(
        KeySystems.FAIRPLAY,
        new MediaKeysMock(),
      );
      await drain();
      const secondMediaKeys = new MediaKeysMock();
      const second = emeController.attemptSetMediaKeys(
        KeySystems.FAIRPLAY,
        secondMediaKeys,
      );
      await drain();
      emeController.onMediaAttached(Events.MEDIA_ATTACHED, {
        media: media as any as HTMLMediaElement,
      });
      await Promise.all([first, second]);

      expect(media.setMediaKeys).callCount(2);
      expect(media.setMediaKeys.args[1][0]).to.equal(secondMediaKeys);
    });

    it('sets MediaKeys on attach when they were removed from the media while detached', async function () {
      setupEach({ emeEnabled: true });
      const mediaKeys = new MediaKeysMock();
      media.setMediaKeys = sinon.spy((keys: MediaKeys | null) => {
        (media as any).mediaKeys = keys;
        return Promise.resolve();
      });
      emeController.onMediaAttached(Events.MEDIA_ATTACHED, {
        media: media as any as HTMLMediaElement,
      });
      await emeController.attemptSetMediaKeys(KeySystems.FAIRPLAY, mediaKeys);

      emeController.onMediaDetached();
      // e.g. cleared by an interstitial asset player
      (media as any).mediaKeys = null;
      const attached = emeController.attemptSetMediaKeys(
        KeySystems.FAIRPLAY,
        mediaKeys,
      );
      await drain();
      emeController.onMediaAttached(Events.MEDIA_ATTACHED, {
        media: media as any as HTMLMediaElement,
      });
      await attached;

      expect(media.setMediaKeys).callCount(2);
      expect((media as any).mediaKeys).to.equal(mediaKeys);
    });

    it('does not clear key IDs on destroy after media with MediaKeys of another player is detached', function () {
      setupEach({ emeEnabled: true });
      // e.g. an interstitial asset player attached to media with the primary player's MediaKeys
      (media as any).mediaKeys = new MediaKeysMock();
      const clearKeyIdsSpy = sinon.spy(LevelKey, 'clearKeyUriToKeyIdMap');
      emeController.onMediaAttached(Events.MEDIA_ATTACHED, {
        media: media as any as HTMLMediaElement,
      });

      emeController.onMediaDetached();
      emeController.destroy();
      const keyIdsCleared = clearKeyIdsSpy.called;
      clearKeyIdsSpy.restore();

      expect(keyIdsCleared).to.be.false;
    });
  });

  describe('setMediaKeysOnManifest', function () {
    const widevineFormat = 'urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed';
    let mediaKeys: MediaKeysMock;
    let createSessionSpy: sinon.SinonSpy;
    let reqMediaKsAccessSpy: sinon.SinonSpy;
    let licenseRequests: sinon.SinonFakeXMLHttpRequest[];

    const setup = (config: { [key: string]: any } = {}) => {
      mediaKeys = new MediaKeysMock();
      createSessionSpy = sinon.spy(mediaKeys, 'createSession');
      reqMediaKsAccessSpy = sinon.spy(() =>
        Promise.resolve({
          keySystem: 'com.widevine.alpha',
          createMediaKeys: () => Promise.resolve(mediaKeys),
        }),
      );
      setupEach({
        emeEnabled: true,
        setMediaKeysOnManifest: true,
        drmSystems: { 'com.widevine.alpha': { licenseUrl: 'http://noop' } },
        requestMediaKeySystemAccessFunc: reqMediaKsAccessSpy,
        ...config,
      });
      licenseRequests = [];
      sinonFakeXMLHttpRequestStatic.onCreate = (xhr) => {
        licenseRequests.push(xhr);
        self.setTimeout(() => {
          (xhr as any).response = new Uint8Array();
          xhr.respond(200, {}, '');
        }, 0);
      };
    };

    const attachMedia = () =>
      emeController.onMediaAttached(Events.MEDIA_ATTACHED, {
        media: media as any as HTMLMediaElement,
      });

    const loadManifest = (sessionKeys: LevelKey[] | null) =>
      emeController.onManifestLoaded(Events.MANIFEST_LOADED, {
        sessionKeys,
      } as any);

    const deferSetMediaKeys = () => {
      let resolveSetMediaKeys!: () => void;
      media.setMediaKeys = sinon.spy(
        (keys: MediaKeys | null) =>
          new Promise<void>((resolve) => {
            resolveSetMediaKeys = resolve;
          }),
      );
      return () => resolveSetMediaKeys();
    };

    const isSettled = (promise: Promise<unknown>) => {
      let settled = false;
      promise.then(
        () => (settled = true),
        () => (settled = true),
      );
      return drain().then(() => settled);
    };

    it('sets MediaKeys on manifest load with session keys when media is attached', async function () {
      setup();
      attachMedia();
      loadManifest([getParsedLevelKey('data://key-uri', widevineFormat)]);
      await drain();

      expect(reqMediaKsAccessSpy).callCount(1);
      expect(media.setMediaKeys).callCount(1);
      expect(media.setMediaKeys).calledWith(mediaKeys);
      expect(createSessionSpy).callCount(0);
      expect(licenseRequests).to.be.empty;
    });

    it('sets MediaKeys on manifest load without session keys for configured key systems', async function () {
      setup();
      attachMedia();
      loadManifest(null);
      await drain();

      expect(reqMediaKsAccessSpy).callCount(1);
      expect(reqMediaKsAccessSpy.args[0][0]).to.equal(KeySystems.WIDEVINE);
      expect(media.setMediaKeys).callCount(1);
      expect(media.setMediaKeys).calledWith(mediaKeys);
      expect(createSessionSpy).callCount(0);
      expect(licenseRequests).to.be.empty;
    });

    it('requests key-system access with the codecs of the manifest levels', async function () {
      setup();
      const hls = new Hls({
        emeEnabled: true,
        setMediaKeysOnManifest: true,
        drmSystems: { 'com.widevine.alpha': { licenseUrl: 'http://noop' } },
        requestMediaKeySystemAccessFunc: reqMediaKsAccessSpy,
      });
      hls.trigger(Events.MANIFEST_LOADED, {
        levels: [
          {
            attrs: new AttrList({}),
            bitrate: 500000,
            name: '',
            url: 'http://www.example.com/0.m3u8',
            audioCodec: 'mp4a.40.2',
            videoCodec: 'avc1.64001f',
          },
        ],
        audioTracks: [],
        iframeVariants: [],
        url: 'http://www.example.com/main.m3u8',
        stats: new LoadStats(),
        networkDetails: null,
        sessionData: null,
        sessionKeys: null,
        contentSteering: null,
        startTimeOffset: null,
        variableList: null,
      } as any);
      await drain();
      hls.destroy();

      expect(reqMediaKsAccessSpy).callCount(1);
      const [keySystemConfig] = reqMediaKsAccessSpy.args[0][1];
      expect(keySystemConfig.videoCapabilities[0].contentType).to.equal(
        'video/mp4; codecs=avc1.64001f',
      );
    });

    it('sets MediaKeys on attach when media is attached after manifest load', async function () {
      setup();
      loadManifest([getParsedLevelKey('data://key-uri', widevineFormat)]);
      await drain();
      expect(reqMediaKsAccessSpy).callCount(1);
      expect(media.setMediaKeys).callCount(0);

      attachMedia();
      await drain();

      expect(media.setMediaKeys).callCount(1);
      expect(media.setMediaKeys).calledWith(mediaKeys);
      expect(createSessionSpy).callCount(0);
      expect(licenseRequests).to.be.empty;
    });

    it('does not set MediaKeys on manifest load when disabled', async function () {
      setup({ setMediaKeysOnManifest: false });
      attachMedia();
      loadManifest([getParsedLevelKey('data://key-uri', widevineFormat)]);
      await drain();

      expect(reqMediaKsAccessSpy).callCount(1);
      expect(media.setMediaKeys).callCount(0);
      expect(
        emeController.loadClear(
          new Fragment(PlaylistLevelType.MAIN, ''),
          [],
          false,
        ),
      ).to.equal(null);
    });

    it('blocks clear fragment loading until MediaKeys are set', async function () {
      setup();
      const resolveSetMediaKeys = deferSetMediaKeys();
      attachMedia();
      loadManifest([getParsedLevelKey('data://key-uri', widevineFormat)]);
      await drain();
      expect(media.setMediaKeys).callCount(1);

      const clearLoad = emeController.loadClear(
        new Fragment(PlaylistLevelType.MAIN, ''),
        [],
        false,
      );
      expect(clearLoad).to.be.a('Promise');
      expect(await isSettled(clearLoad!)).to.be.false;

      resolveSetMediaKeys();
      expect(await isSettled(clearLoad!)).to.be.true;
    });

    it('does not create a key session before MediaKeys are set', async function () {
      setup();
      const resolveSetMediaKeys = deferSetMediaKeys();
      attachMedia();
      loadManifest(null);
      await drain();

      const keyLoad = emeController.loadKey(
        getEncryptedFrag(getParsedLevelKey('data://key-uri', widevineFormat)),
      );
      await drain();
      expect(createSessionSpy).callCount(0);

      resolveSetMediaKeys();
      await keyLoad;
      expect(media.setMediaKeys).callCount(1);
      expect(createSessionSpy).callCount(1);
    });

    it('falls back to loading keys when setting MediaKeys on manifest load fails', async function () {
      setup();
      const setMediaKeys = sinon.stub<[MediaKeys | null], Promise<void>>();
      setMediaKeys.onFirstCall().rejects(new Error('InvalidStateError'));
      setMediaKeys.resolves();
      media.setMediaKeys = setMediaKeys;
      attachMedia();
      loadManifest(null);
      await drain();

      expect(setMediaKeys).callCount(1);
      expect(emeController.hls.trigger).not.to.have.been.called;
      expect(
        emeController.loadClear(
          new Fragment(PlaylistLevelType.MAIN, ''),
          [],
          false,
        ),
      ).to.equal(null);

      await emeController.loadKey(
        getEncryptedFrag(getParsedLevelKey('data://key-uri', widevineFormat)),
      );
      expect(setMediaKeys).callCount(2);
      expect(createSessionSpy).callCount(1);
    });

    it('does not report an error when key-system access fails on manifest load', async function () {
      setup({
        requestMediaKeySystemAccessFunc: () =>
          Promise.reject(new Error('not supported')),
      });
      attachMedia();
      loadManifest(null);
      await drain();

      expect(emeController.hls.trigger).not.to.have.been.called;
      expect(
        emeController.loadClear(
          new Fragment(PlaylistLevelType.MAIN, ''),
          [],
          false,
        ),
      ).to.equal(null);
    });

    it('stops blocking fragment loading when a new source is loaded before media is attached', async function () {
      setup();
      loadManifest(null);
      await drain();
      const clearLoad = emeController.loadClear(
        new Fragment(PlaylistLevelType.MAIN, ''),
        [],
        false,
      );

      emeController.onManifestLoading();

      expect(
        emeController.loadClear(
          new Fragment(PlaylistLevelType.MAIN, ''),
          [],
          false,
        ),
      ).to.equal(null);
      await clearLoad;
      expect(emeController.hls.trigger).not.to.have.been.called;
    });

    it('stops blocking fragment loading when destroyed before media is attached', async function () {
      setup();
      loadManifest(null);
      await drain();
      const clearLoad = emeController.loadClear(
        new Fragment(PlaylistLevelType.MAIN, ''),
        [],
        false,
      );

      emeController.destroy();

      await clearLoad;
      expect(media.setMediaKeys).callCount(0);
    });

    it('rejects key loading when destroyed before media is attached', async function () {
      setup();
      loadManifest(null);
      await drain();
      const keyLoad = emeController.loadKey(
        getEncryptedFrag(getParsedLevelKey('data://key-uri', widevineFormat)),
      );

      emeController.destroy();

      await keyLoad.then(
        () => {
          throw new Error('Expected key load to reject');
        },
        (error) => expect(error.message).to.equal('invalid state'),
      );
      expect(media.setMediaKeys).callCount(0);
    });
  });

  describe('multi-key licenses', function () {
    class MultiKeySessionMock extends MediaKeySessionMock {
      generateRequest() {
        this.emit('message', {
          messageType: 'license-request',
          message: new Uint8Array(0),
        });
        return Promise.resolve();
      }

      setKeyStatuses(statuses: [Uint8Array<ArrayBuffer>, MediaKeyStatus][]) {
        this._keyStatuses.clear();
        statuses.forEach(([keyId, status]) =>
          this._keyStatuses.set(keyId, status),
        );
        this.emit('keystatuseschange', {});
      }
    }

    const sharedUri = 'data:text/plain;base64,shared-pssh';
    const KEY_STATUS_GRACE_MS = 1000;
    const audioKid = new Uint8Array(16).fill(0x1a);
    const sdKid = new Uint8Array(16).fill(0x2b);
    const hdKid = new Uint8Array(16).fill(0x3c);
    const unusedKid = new Uint8Array(16).fill(0x50);

    let sessions: MultiKeySessionMock[];
    let createSessionSpy: sinon.SinonSpy;
    let licenseRequestCount: number;

    const getKeyFrag = (
      keyId: Uint8Array<ArrayBuffer>,
      type: PlaylistLevelType = PlaylistLevelType.MAIN,
      uri: string = sharedUri,
    ) => {
      const levelKey = getParsedLevelKey(uri, KeySystemFormats.WIDEVINE);
      levelKey.keyId = keyId;
      const frag = new Fragment(type, '');
      frag.levelkeys = { [levelKey.keyFormat]: levelKey };
      frag.setKeyFormat(KeySystemFormats.WIDEVINE);
      return frag as EncryptedFragment;
    };

    const getErrorEvents = () =>
      (emeController.hls.trigger as sinon.SinonSpy)
        .getCalls()
        .filter((call) => call.args[0] === Events.ERROR)
        .map((call) => call.args[1]);

    beforeEach(function () {
      sessions = [];
      licenseRequestCount = 0;
      createSessionSpy = sinon.spy(() => {
        const session = new MultiKeySessionMock();
        sessions.push(session);
        return session;
      });
      setupEach({
        emeEnabled: true,
        drmSystems: { 'com.widevine.alpha': { licenseUrl: 'http://noop' } },
        requestMediaKeySystemAccessFunc: () =>
          Promise.resolve({
            keySystem: 'com.widevine.alpha',
            createMediaKeys: () =>
              Promise.resolve({
                setServerCertificate: () => Promise.resolve(),
                createSession: createSessionSpy,
              }),
          }),
      });
      sinonFakeXMLHttpRequestStatic.onCreate = (
        xhr: sinon.SinonFakeXMLHttpRequest,
      ) => {
        licenseRequestCount++;
        self.setTimeout(() => {
          (xhr as any).response = new Uint8Array();
          xhr.respond(200, {}, '');
        }, 0);
      };
      emeController.onMediaAttached(Events.MEDIA_ATTACHED, {
        media: media as any as HTMLMediaElement,
      });
    });

    it('resolves every key from one license request when all keys are usable', function () {
      const audioFrag = getKeyFrag(audioKid, PlaylistLevelType.AUDIO);
      const sdFrag = getKeyFrag(sdKid);
      const hdFrag = getKeyFrag(hdKid);
      const loads = [audioFrag, sdFrag, hdFrag].map((frag) =>
        emeController.loadKey(frag),
      );
      return drain()
        .then(() => {
          expect(createSessionSpy).callCount(1);
          sessions[0].setKeyStatuses([
            [audioKid, 'usable'],
            [sdKid, 'usable'],
            [hdKid, 'usable'],
          ]);
          return Promise.all(loads);
        })
        .then((levelKeys) => {
          expect(levelKeys).to.deep.equal([
            audioFrag.decryptdata,
            sdFrag.decryptdata,
            hdFrag.decryptdata,
          ]);
          expect(createSessionSpy).callCount(1);
          expect(licenseRequestCount).to.equal(1);
          expect(getErrorEvents()).to.be.empty;
        });
    });

    it('rejects only the restricted key with a non-fatal error carrying the fragment', function () {
      const sdFrag = getKeyFrag(sdKid);
      const hdFrag = getKeyFrag(hdKid);
      const sdLoad = emeController.loadKey(sdFrag);
      const hdLoad = emeController.loadKey(hdFrag).then(
        () => expect.fail('HD key should be rejected'),
        (error) => error,
      );
      return drain()
        .then(() => {
          sessions[0].setKeyStatuses([
            [audioKid, 'usable'],
            [sdKid, 'usable'],
            [hdKid, 'output-restricted'],
          ]);
          return Promise.all([sdLoad, hdLoad]);
        })
        .then(([sdKey, hdError]) => {
          expect(sdKey).to.equal(sdFrag.decryptdata);
          expect(hdError.data.details).to.equal(
            ErrorDetails.KEY_SYSTEM_STATUS_OUTPUT_RESTRICTED,
          );
          expect(hdError.data.fatal).to.be.false;
          expect(hdError.data.frag).to.equal(hdFrag);
          expect(hdError.data.decryptdata).to.equal(hdFrag.decryptdata);
          expect(getErrorEvents()).to.be.empty;
          expect(emeController.mediaKeySessions.length).to.equal(1);
          return emeController.loadKey(getKeyFrag(sdKid));
        });
    });

    it('rejects an internal-error key without failing the license or reporting unused keys', function () {
      const audioFrag = getKeyFrag(audioKid, PlaylistLevelType.AUDIO);
      const sdFrag = getKeyFrag(sdKid);
      const hdFrag = getKeyFrag(hdKid);
      const loads = [audioFrag, sdFrag].map((frag) =>
        emeController.loadKey(frag),
      );
      return drain()
        .then(() => {
          sessions[0].setKeyStatuses([
            [audioKid, 'usable'],
            [sdKid, 'usable'],
            [hdKid, 'internal-error'],
            [unusedKid, 'internal-error'],
          ]);
          return Promise.all(loads);
        })
        .then(() =>
          emeController.loadKey(hdFrag).then(
            () => expect.fail('HD key should be rejected'),
            (error) => error,
          ),
        )
        .then((hdError) => {
          expect(hdError.data.details).to.equal(
            ErrorDetails.KEY_SYSTEM_STATUS_INTERNAL_ERROR,
          );
          expect(hdError.data.fatal).to.be.false;
          expect(hdError.data.frag).to.equal(hdFrag);
          expect(getErrorEvents()).to.be.empty;
          expect(emeController.mediaKeySessions.length).to.equal(1);
        });
    });

    it('rejects a key missing from an applied license with a non-fatal error', function () {
      const clock = sinon.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      });
      const sdFrag = getKeyFrag(sdKid);
      const hdFrag = getKeyFrag(hdKid);
      const sdLoad = emeController.loadKey(sdFrag);
      let hdSettled = false;
      const hdLoad = emeController.loadKey(hdFrag).then(
        () => expect.fail('HD key should be rejected'),
        (error) => {
          hdSettled = true;
          return error;
        },
      );
      return clock
        .tickAsync(0)
        .then(() => {
          sessions[0].setKeyStatuses([
            [audioKid, 'usable'],
            [sdKid, 'usable'],
          ]);
          return sdLoad;
        })
        .then(() => clock.tickAsync(999))
        .then(() => {
          expect(hdSettled).to.be.false;
          return clock.tickAsync(1);
        })
        .then(() => hdLoad)
        .then((hdError) => {
          expect(hdError.data.details).to.equal(
            ErrorDetails.KEY_SYSTEM_KEY_NOT_IN_LICENSE,
          );
          expect(hdError.data.fatal).to.be.false;
          expect(hdError.data.frag).to.equal(hdFrag);
          expect(createSessionSpy).callCount(1);
          expect(licenseRequestCount).to.equal(1);
          const nextHdFrag = getKeyFrag(hdKid);
          return emeController.loadKey(nextHdFrag).then(
            () => expect.fail('HD key should be rejected'),
            (error) => {
              expect(error.data.details).to.equal(
                ErrorDetails.KEY_SYSTEM_KEY_NOT_IN_LICENSE,
              );
              expect(error.data.frag).to.equal(nextHdFrag);
            },
          );
        })
        .then(() => {
          expect(getErrorEvents()).to.be.empty;
        })
        .finally(() => clock.restore());
    });

    it('rejects a missing originating key when the license reports another playlist key ID', function () {
      const clock = sinon.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance'],
      });
      emeController.hls.levelController.levels[0].details = {
        encryptedFragments: [getKeyFrag(sdKid)],
      };
      const hdFrag = getKeyFrag(hdKid);
      const hdLoad = emeController.loadKey(hdFrag).then(
        () => expect.fail('HD key should be rejected'),
        (error) => error,
      );
      return clock
        .tickAsync(0)
        .then(() => {
          sessions[0].setKeyStatuses([
            [audioKid, 'usable'],
            [sdKid, 'usable'],
          ]);
          return clock.tickAsync(KEY_STATUS_GRACE_MS);
        })
        .then(() => hdLoad)
        .then((hdError) => {
          expect(hdError.data.details).to.equal(
            ErrorDetails.KEY_SYSTEM_KEY_NOT_IN_LICENSE,
          );
          expect(hdError.data.fatal).to.be.false;
          expect(hdError.data.frag).to.equal(hdFrag);
          expect(getErrorEvents()).to.be.empty;
        })
        .finally(() => clock.restore());
    });

    it('does not reject a key when the license reports no playlist key IDs', function () {
      const sdFrag = getKeyFrag(sdKid);
      const sdLoad = emeController.loadKey(sdFrag);
      return drain()
        .then(() => {
          sessions[0].setKeyStatuses([[unusedKid, 'usable']]);
          return sdLoad;
        })
        .then((sdKey) => {
          expect(sdKey).to.equal(sdFrag.decryptdata);
          expect(getErrorEvents()).to.be.empty;
        });
    });

    it('resolves a license request when the originating key is restricted and another key is usable', function () {
      const hdFrag = getKeyFrag(hdKid);
      const sdFrag = getKeyFrag(sdKid);
      const hdLoad = emeController.loadKey(hdFrag).then(
        () => expect.fail('HD key should be rejected'),
        (error) => error,
      );
      const sdLoad = emeController.loadKey(sdFrag);
      return drain()
        .then(() => {
          expect(sessions[0]).to.exist;
          sessions[0].setKeyStatuses([
            [sdKid, 'usable'],
            [hdKid, 'output-restricted'],
          ]);
          return Promise.all([hdLoad, sdLoad]);
        })
        .then(([hdError, sdKey]) => {
          expect(hdError.data.details).to.equal(
            ErrorDetails.KEY_SYSTEM_STATUS_OUTPUT_RESTRICTED,
          );
          expect(hdError.data.fatal).to.be.false;
          expect(sdKey).to.equal(sdFrag.decryptdata);
          expect(createSessionSpy).callCount(1);
          expect(emeController.mediaKeySessions.length).to.equal(1);
          expect(getErrorEvents()).to.be.empty;
        });
    });

    it('resolves a license request when the originating key has an internal-error and another key is usable', function () {
      const hdFrag = getKeyFrag(hdKid);
      const sdFrag = getKeyFrag(sdKid);
      const hdLoad = emeController.loadKey(hdFrag).then(
        () => expect.fail('HD key should be rejected'),
        (error) => error,
      );
      const sdLoad = emeController.loadKey(sdFrag);
      return drain()
        .then(() => {
          sessions[0].setKeyStatuses([
            [sdKid, 'usable'],
            [hdKid, 'internal-error'],
          ]);
          return Promise.all([hdLoad, sdLoad]);
        })
        .then(([hdError, sdKey]) => {
          expect(hdError.data.details).to.equal(
            ErrorDetails.KEY_SYSTEM_STATUS_INTERNAL_ERROR,
          );
          expect(hdError.data.fatal).to.be.false;
          expect(hdError.data.frag).to.equal(hdFrag);
          expect(sdKey).to.equal(sdFrag.decryptdata);
          expect(emeController.mediaKeySessions.length).to.equal(1);
          expect(getErrorEvents()).to.be.empty;
        });
    });

    it('rejects a key with its own URI from the statuses of licenses for other URIs', function () {
      const audioFrag = getKeyFrag(
        audioKid,
        PlaylistLevelType.AUDIO,
        'data://audio-uri',
      );
      const sdFrag = getKeyFrag(sdKid, PlaylistLevelType.MAIN, 'data://sd-uri');
      const hdFrag = getKeyFrag(hdKid, PlaylistLevelType.MAIN, 'data://hd-uri');
      const loads = [audioFrag, sdFrag].map((frag) =>
        emeController.loadKey(frag),
      );
      const licenseStatuses: [Uint8Array<ArrayBuffer>, MediaKeyStatus][] = [
        [audioKid, 'usable'],
        [sdKid, 'usable'],
        [hdKid, 'internal-error'],
        [unusedKid, 'internal-error'],
      ];
      return drain()
        .then(() => {
          expect(createSessionSpy).callCount(2);
          sessions[0].setKeyStatuses(licenseStatuses);
          sessions[1].setKeyStatuses(licenseStatuses);
          return Promise.all(loads);
        })
        .then(() =>
          emeController.loadKey(hdFrag).then(
            () => expect.fail('HD key should be rejected'),
            (error) => error,
          ),
        )
        .then((hdError) => {
          expect(hdError.data.details).to.equal(
            ErrorDetails.KEY_SYSTEM_STATUS_INTERNAL_ERROR,
          );
          expect(hdError.data.fatal).to.be.false;
          expect(hdError.data.frag).to.equal(hdFrag);
          expect(createSessionSpy).callCount(2);
          expect(licenseRequestCount).to.equal(2);
          expect(getErrorEvents()).to.be.empty;
        });
    });

    it('resolves a pending key once a license for another URI makes it usable', function () {
      const audioFrag = getKeyFrag(
        audioKid,
        PlaylistLevelType.AUDIO,
        'data://audio-uri',
      );
      const sdFrag = getKeyFrag(sdKid, PlaylistLevelType.MAIN, 'data://sd-uri');
      const loads = [audioFrag, sdFrag].map((frag) =>
        emeController.loadKey(frag),
      );
      return drain()
        .then(() => {
          expect(createSessionSpy).callCount(2);
          sessions[0].setKeyStatuses([
            [audioKid, 'usable'],
            [sdKid, 'usable'],
          ]);
          return Promise.all(loads);
        })
        .then((levelKeys) => {
          expect(levelKeys).to.deep.equal([
            audioFrag.decryptdata,
            sdFrag.decryptdata,
          ]);
          sessions[1].setKeyStatuses([[sdKid, 'usable']]);
          return drain();
        })
        .then(() => {
          expect(licenseRequestCount).to.equal(2);
          expect(getErrorEvents()).to.be.empty;
        });
    });

    it('ignores a failed license request for a key another license made usable', function () {
      const xhrs: sinon.SinonFakeXMLHttpRequest[] = [];
      sinonFakeXMLHttpRequestStatic.onCreate = (
        xhr: sinon.SinonFakeXMLHttpRequest,
      ) => {
        xhrs.push(xhr);
      };
      const audioFrag = getKeyFrag(
        audioKid,
        PlaylistLevelType.AUDIO,
        'data://audio-uri',
      );
      const sdFrag = getKeyFrag(sdKid, PlaylistLevelType.MAIN, 'data://sd-uri');
      const loads = [audioFrag, sdFrag].map((frag) =>
        emeController.loadKey(frag),
      );
      return drain()
        .then(() => drain())
        .then(() => {
          expect(xhrs.length).to.equal(2);
          (xhrs[0] as any).response = new Uint8Array();
          xhrs[0].respond(200, {}, '');
          return drain();
        })
        .then(() => {
          sessions[0].setKeyStatuses([
            [audioKid, 'usable'],
            [sdKid, 'usable'],
          ]);
          return Promise.all(loads);
        })
        .then(() => {
          xhrs[1].respond(403, {}, '');
          return drain().then(() => drain());
        })
        .then(() => {
          expect(getErrorEvents()).to.be.empty;
          expect(emeController.mediaKeySessions.length).to.equal(1);
          return emeController.loadKey(
            getKeyFrag(sdKid, PlaylistLevelType.MAIN, 'data://sd-uri'),
          );
        })
        .then(() => {
          expect(xhrs.length).to.equal(2);
        });
    });

    it('fails the license request when no key is usable', function () {
      const sdFrag = getKeyFrag(sdKid);
      const sdLoad = emeController.loadKey(sdFrag).then(
        () => expect.fail('SD key should be rejected'),
        (error) => error,
      );
      return drain()
        .then(() => drain())
        .then(() => {
          expect(licenseRequestCount).to.equal(1);
          sessions[0].setKeyStatuses([
            [sdKid, 'output-restricted'],
            [hdKid, 'output-restricted'],
          ]);
          return sdLoad;
        })
        .then((sdError) => {
          expect(sdError.data.details).to.equal(
            ErrorDetails.KEY_SYSTEM_STATUS_OUTPUT_RESTRICTED,
          );
          expect(emeController.mediaKeySessions.length).to.equal(0);
        });
    });

    it('reports a non-fatal error for a loaded key that becomes restricted', function () {
      const sdFrag = getKeyFrag(sdKid);
      const hdFrag = getKeyFrag(hdKid);
      const loads = [sdFrag, hdFrag].map((frag) => emeController.loadKey(frag));
      return drain()
        .then(() => {
          sessions[0].setKeyStatuses([
            [audioKid, 'usable'],
            [sdKid, 'usable'],
            [hdKid, 'usable'],
            [unusedKid, 'usable'],
          ]);
          return Promise.all(loads);
        })
        .then(() => {
          expect(getErrorEvents()).to.be.empty;
          const restricted: [Uint8Array<ArrayBuffer>, MediaKeyStatus][] = [
            [audioKid, 'usable'],
            [sdKid, 'usable'],
            [hdKid, 'output-restricted'],
            [unusedKid, 'output-restricted'],
          ];
          sessions[0].setKeyStatuses(restricted);
          sessions[0].setKeyStatuses(restricted);
          const errors = getErrorEvents();
          expect(errors).to.have.length(1);
          expect(errors[0].details).to.equal(
            ErrorDetails.KEY_SYSTEM_STATUS_OUTPUT_RESTRICTED,
          );
          expect(errors[0].fatal).to.be.false;
          expect(errors[0].frag).to.equal(hdFrag);
          expect(errors[0].decryptdata).to.equal(hdFrag.decryptdata);
          return emeController.loadKey(getKeyFrag(sdKid));
        });
    });

    it('reports a loaded key once when every session holding it becomes restricted', function () {
      const audioFrag = getKeyFrag(
        audioKid,
        PlaylistLevelType.AUDIO,
        'data://audio-uri',
      );
      const hdFrag = getKeyFrag(hdKid, PlaylistLevelType.MAIN, 'data://hd-uri');
      const loads = [audioFrag, hdFrag].map((frag) =>
        emeController.loadKey(frag),
      );
      const usable: [Uint8Array<ArrayBuffer>, MediaKeyStatus][] = [
        [audioKid, 'usable'],
        [hdKid, 'usable'],
      ];
      const restricted: [Uint8Array<ArrayBuffer>, MediaKeyStatus][] = [
        [audioKid, 'usable'],
        [hdKid, 'output-restricted'],
      ];
      return drain()
        .then(() => {
          sessions[0].setKeyStatuses(usable);
          sessions[1].setKeyStatuses(usable);
          return Promise.all(loads);
        })
        .then(() => {
          sessions[0].setKeyStatuses(restricted);
          expect(getErrorEvents()).to.be.empty;
          sessions[1].setKeyStatuses(restricted);
          const errors = getErrorEvents();
          expect(errors).to.have.length(1);
          expect(errors[0].details).to.equal(
            ErrorDetails.KEY_SYSTEM_STATUS_OUTPUT_RESTRICTED,
          );
          expect(errors[0].frag).to.equal(hdFrag);
        });
    });

    it('rejects a downscaled key at load and when a loaded key becomes downscaled', function () {
      const sdFrag = getKeyFrag(sdKid);
      const hdFrag = getKeyFrag(hdKid);
      const loads = [sdFrag, hdFrag].map((frag) => emeController.loadKey(frag));
      return drain()
        .then(() => {
          sessions[0].setKeyStatuses([
            [sdKid, 'usable'],
            [hdKid, 'usable'],
          ]);
          return Promise.all(loads);
        })
        .then(() => {
          sessions[0].setKeyStatuses([
            [sdKid, 'usable'],
            [hdKid, 'output-downscaled'],
          ]);
          const errors = getErrorEvents();
          expect(errors).to.have.length(1);
          expect(errors[0].details).to.equal(
            ErrorDetails.KEY_SYSTEM_STATUS_INTERNAL_ERROR,
          );
          expect(errors[0].fatal).to.be.false;
          expect(errors[0].frag).to.equal(hdFrag);
          return emeController.loadKey(getKeyFrag(hdKid)).then(
            () => expect.fail('HD key should be rejected'),
            (error) => error,
          );
        })
        .then((hdError) => {
          expect(hdError.data.details).to.equal(
            ErrorDetails.KEY_SYSTEM_STATUS_INTERNAL_ERROR,
          );
          expect(hdError.data.fatal).to.be.false;
          expect(emeController.mediaKeySessions.length).to.equal(1);
        });
    });
  });
});
