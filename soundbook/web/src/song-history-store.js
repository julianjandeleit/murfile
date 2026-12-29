const DATABASE_NAME = 'soundbook-song-history';
const DATABASE_VERSION = 2;
const STORE_NAME = 'completed-songs';
const PCM_STORE_NAME = 'pcm-chunks';

let databasePromise;

function openDatabase() {
  if (!('indexedDB' in globalThis)) {
    return Promise.reject(new Error('IndexedDB is unavailable.'));
  }

  if (!databasePromise) {
    databasePromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);

      request.onupgradeneeded = () => {
        const database = request.result;
        if (!database.objectStoreNames.contains(STORE_NAME)) {
          database.createObjectStore(STORE_NAME, { keyPath: 'bookId' });
        }
        if (!database.objectStoreNames.contains(PCM_STORE_NAME)) {
          const pcmStore = database.createObjectStore(PCM_STORE_NAME, {
            keyPath: ['bookId', 'startFrame'],
          });
          pcmStore.createIndex('by-book-id', 'bookId', { unique: false });
        }
      };

      request.onsuccess = () => {
        const database = request.result;
        database.onversionchange = () => {
          database.close();
          databasePromise = undefined;
        };
        resolve(database);
      };

      request.onerror = () => {
        reject(request.error || new Error('Could not open song history database.'));
      };

      request.onblocked = () => {
        reject(new Error('Opening the song history database was blocked.'));
      };
    }).catch((error) => {
      databasePromise = undefined;
      throw error;
    });
  }

  return databasePromise;
}

export async function getStoredSongs() {
  const database = await openDatabase();

  return new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, 'readonly');
    const request = transaction.objectStore(STORE_NAME).getAll();
    let records = [];

    request.onsuccess = () => {
      records = request.result || [];
    };

    request.onerror = () => {
      reject(request.error || new Error('Could not read completed songs.'));
    };

    transaction.oncomplete = () => resolve(records);
    transaction.onabort = () => {
      reject(transaction.error || new Error('Reading completed songs was aborted.'));
    };
  });
}

export async function putStoredSong(song) {
  const database = await openDatabase();

  return new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, 'readwrite');
    transaction.objectStore(STORE_NAME).put(song);
    transaction.oncomplete = resolve;
    transaction.onabort = () => {
      reject(transaction.error || new Error('Could not persist completed song.'));
    };
  });
}

export async function putStoredPcmChunk(chunk) {
  const database = await openDatabase();

  return new Promise((resolve, reject) => {
    const transaction = database.transaction(PCM_STORE_NAME, 'readwrite');
    transaction.objectStore(PCM_STORE_NAME).put(chunk);
    transaction.oncomplete = resolve;
    transaction.onabort = () => {
      reject(transaction.error || new Error('Could not persist decoded audio.'));
    };
  });
}

export async function getStoredPcmChunks(bookId) {
  const database = await openDatabase();

  return new Promise((resolve, reject) => {
    const transaction = database.transaction(PCM_STORE_NAME, 'readonly');
    const request = transaction.objectStore(PCM_STORE_NAME)
      .index('by-book-id')
      .getAll(IDBKeyRange.only(bookId));
    let chunks = [];

    request.onsuccess = () => {
      chunks = request.result || [];
    };

    request.onerror = () => {
      reject(request.error || new Error('Could not read decoded audio.'));
    };

    transaction.oncomplete = () => resolve(chunks);
    transaction.onabort = () => {
      reject(transaction.error || new Error('Reading decoded audio was aborted.'));
    };
  });
}

export async function deleteStoredSong(bookId) {
  const database = await openDatabase();

  return new Promise((resolve, reject) => {
    const transaction = database.transaction(
      [STORE_NAME, PCM_STORE_NAME],
      'readwrite',
    );
    transaction.objectStore(STORE_NAME).delete(bookId);

    const pcmStore = transaction.objectStore(PCM_STORE_NAME);
    const request = pcmStore.index('by-book-id').openKeyCursor(IDBKeyRange.only(bookId));
    request.onsuccess = () => {
      const cursor = request.result;
      if (cursor) {
        cursor.delete();
        cursor.continue();
      }
    };

    transaction.oncomplete = resolve;
    transaction.onabort = () => {
      reject(transaction.error || new Error('Could not remove completed song and its audio.'));
    };
  });
}
