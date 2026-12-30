import { WebSocket } from 'ws';
import { serverNowMs } from '../clock.js';
import { MAX_ROOM_PEERS, MAX_WS_PER_IP } from '../config.js';
import { computeTargetMediaTime } from '../validators.js';

export function sendWs(ws, payload) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

export function createRoomHub(store) {
  // Map<roomCode, Map<clientId, ClientEntry>>
  const activeRooms = new Map();
  // Map<ipHash, number>
  const activeWsByIp = new Map();

  function getRoomPeers(code) {
    const bucket = activeRooms.get(code);
    if (!bucket) return [];
    return Array.from(bucket.values()).map((c) => ({
      id: c.id,
      name: c.name,
      device: c.device,
      hasVideo: c.hasVideo,
      videoName: c.videoName,
      videoDuration: c.videoDuration,
      ready: c.ready,
      buffering: c.buffering,
      rttMs: c.rttMs,
      driftMs: c.driftMs,
    }));
  }

  function broadcastRoom(code, payload, excludeId = null) {
    const bucket = activeRooms.get(code);
    if (!bucket) return;
    const serialized = JSON.stringify(payload);
    for (const [id, client] of bucket.entries()) {
      if (excludeId && id === excludeId) continue;
      if (client.ws.readyState === WebSocket.OPEN) {
        client.ws.send(serialized);
      }
    }
  }

  function broadcastPeers(code) {
    broadcastRoom(code, {
      type: 'room:peers',
      peers: getRoomPeers(code),
    });
  }

  function serializeRoom(room) {
    const now = serverNowMs();
    const peerCount = activeRooms.get(room.code)?.size ?? 0;
    return {
      ...room,
      serverNow: now,
      currentTime: computeTargetMediaTime(room, now),
      peerCount,
      maxPeers: MAX_ROOM_PEERS,
    };
  }

  async function broadcastRoomState(code, actorName = null, action = null) {
    const room = await store.getRoom(code);
    if (!room) return;
    broadcastRoom(code, {
      type: 'room:state',
      state: serializeRoom(room),
      actorName,
      action,
    });
  }

  function acquireIpSlot(ipHash) {
    const current = activeWsByIp.get(ipHash) || 0;
    if (current >= MAX_WS_PER_IP) return false;
    activeWsByIp.set(ipHash, current + 1);
    return true;
  }

  function releaseIpSlot(ipHash) {
    const next = (activeWsByIp.get(ipHash) || 1) - 1;
    if (next <= 0) activeWsByIp.delete(ipHash);
    else activeWsByIp.set(ipHash, next);
  }

  function joinClient(code, client, fpHash) {
    let bucket = activeRooms.get(code);
    if (!bucket) {
      bucket = new Map();
      activeRooms.set(code, bucket);
    }

    const alreadyInRoom = bucket.has(client.id);
    if (!alreadyInRoom && bucket.size >= MAX_ROOM_PEERS) {
      // Allow the exact same device profile to reclaim its stale tab slot when reconnecting.
      let replacedId = null;
      if (fpHash) {
        for (const [existingId, existing] of bucket.entries()) {
          if (existing.deviceHash === fpHash) {
            replacedId = existingId;
            try {
              existing.ws.close(4009, 'Replaced by newer tab');
            } catch {
              // noop
            }
            bucket.delete(existingId);
            break;
          }
        }
      }
      if (!replacedId) {
        return { ok: false, reason: 'full' };
      }
    }

    if (client.roomCode && client.roomCode !== code) {
      removeClient(client);
    }

    client.roomCode = code;
    bucket.set(client.id, client);
    return { ok: true, isNewJoin: !alreadyInRoom };
  }

  function removeClient(client) {
    if (!client.roomCode) return;
    const bucket = activeRooms.get(client.roomCode);
    if (!bucket) return;
    bucket.delete(client.id);
    if (bucket.size === 0) {
      activeRooms.delete(client.roomCode);
    } else {
      broadcastPeers(client.roomCode);
      broadcastRoom(client.roomCode, {
        type: 'room:notice',
        message: `${client.name} left`,
      });
    }
    client.roomCode = null;
  }

  function closeDeletedRoom(code) {
    const bucket = activeRooms.get(code);
    if (!bucket) return;
    broadcastRoom(code, { type: 'room:deleted', code });
    for (const client of bucket.values()) {
      client.ws.close(4004, 'Room deleted');
    }
    activeRooms.delete(code);
  }

  return {
    getRoomPeers,
    broadcastRoom,
    broadcastPeers,
    broadcastRoomState,
    serializeRoom,
    acquireIpSlot,
    releaseIpSlot,
    joinClient,
    removeClient,
    closeDeletedRoom,
    activeRoomCount: () => activeRooms.size,
    activeRoomCodes: () => new Set(activeRooms.keys()),
  };
}
