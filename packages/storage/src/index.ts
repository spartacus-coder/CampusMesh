export * from "./db";
export * from "./dexie-adapter";

import type {
  Contact,
  Conversation,
  IdentityProfile,
  DeliveryState,
  MeshGroup,
  DtnEnvelope,
  RatchetSessionRecord,
} from "@campusmesh/shared-types";
import type { IStoragePort } from "./dexie-adapter";
import type { StoredKeystoreRecord, StoredMessage, QueuedMessage } from "./db";

export class InMemoryStorageAdapter implements IStoragePort {
  private identity: IdentityProfile | null = null;
  private keystores: Map<string, StoredKeystoreRecord> = new Map();
  private contacts: Map<string, Contact> = new Map();
  private groups: Map<string, MeshGroup> = new Map();
  private conversations: Map<string, Conversation> = new Map();
  private messages: Map<string, StoredMessage> = new Map();
  private outbox: Map<string, QueuedMessage> = new Map();
  private dtnEnvelopes: Map<string, DtnEnvelope> = new Map();
  private ratchetSessions: Map<string, RatchetSessionRecord> = new Map();

  async saveIdentity(identity: IdentityProfile): Promise<void> {
    this.identity = identity;
  }

  async getIdentity(): Promise<IdentityProfile | null> {
    return this.identity;
  }

  async saveKeystore(record: StoredKeystoreRecord): Promise<void> {
    this.keystores.set(record.id, record);
  }

  async getKeystore(id = "primary"): Promise<StoredKeystoreRecord | null> {
    return this.keystores.get(id) ?? null;
  }

  async saveContact(contact: Contact): Promise<void> {
    this.contacts.set(contact.id, contact);
  }

  async getContacts(): Promise<Contact[]> {
    return Array.from(this.contacts.values());
  }

  async getContactByFingerprint(fingerprint: string): Promise<Contact | null> {
    for (const c of this.contacts.values()) {
      if (c.fingerprint === fingerprint) return c;
    }
    return null;
  }

  async deleteContact(id: string): Promise<void> {
    this.contacts.delete(id);
  }

  async saveGroup(group: MeshGroup): Promise<void> {
    this.groups.set(group.id, group);
  }

  async getGroups(): Promise<MeshGroup[]> {
    return Array.from(this.groups.values()).sort(
      (a, b) => b.createdAt - a.createdAt,
    );
  }

  async getGroup(id: string): Promise<MeshGroup | null> {
    return this.groups.get(id) ?? null;
  }

  async deleteGroup(id: string): Promise<void> {
    this.groups.delete(id);
  }

  async saveConversation(conversation: Conversation): Promise<void> {
    this.conversations.set(conversation.id, conversation);
  }

  async getConversations(): Promise<Conversation[]> {
    return Array.from(this.conversations.values()).sort(
      (a, b) => (b.lastMessageTimestamp || 0) - (a.lastMessageTimestamp || 0),
    );
  }

  async getConversation(id: string): Promise<Conversation | null> {
    const conv = this.conversations.get(id);
    if (conv) return conv;
    const altId = id.startsWith("conv-") ? id.slice(5) : `conv-${id}`;
    return this.conversations.get(altId) ?? null;
  }

  async saveMessage(message: StoredMessage): Promise<void> {
    this.messages.set(message.id, message);
  }

  async saveMessages(messages: StoredMessage[]): Promise<number> {
    for (const m of messages) {
      this.messages.set(m.id, m);
    }
    return messages.length;
  }

  async getMessages(
    conversationId: string,
    limit = 50,
    beforeTimestamp?: number,
  ): Promise<StoredMessage[]> {
    const altId = conversationId.startsWith("conv-")
      ? conversationId.slice(5)
      : `conv-${conversationId}`;
    return Array.from(this.messages.values())
      .filter(
        (m) =>
          (m.conversationId === conversationId || m.conversationId === altId) &&
          (beforeTimestamp === undefined || m.timestamp < beforeTimestamp),
      )
      .sort((a, b) => a.timestamp - b.timestamp)
      .slice(-limit);
  }

  async updateMessageDeliveryState(
    id: string,
    state: DeliveryState,
  ): Promise<void> {
    const msg = this.messages.get(id);
    if (msg) {
      msg.deliveryState = state;
    }
  }

  async queueOutboxMessage(message: QueuedMessage): Promise<void> {
    this.outbox.set(message.id, message);
  }

  async getPendingOutboxMessages(limit = 20): Promise<QueuedMessage[]> {
    return Array.from(this.outbox.values())
      .sort((a, b) => a.createdAt - b.createdAt)
      .slice(0, limit);
  }

  async removeOutboxMessage(id: string): Promise<void> {
    this.outbox.delete(id);
  }

  async saveDtnEnvelope(envelope: DtnEnvelope): Promise<void> {
    this.dtnEnvelopes.set(envelope.id, envelope);
  }

  async getDtnEnvelope(id: string): Promise<DtnEnvelope | null> {
    return this.dtnEnvelopes.get(id) ?? null;
  }

  async getDtnEnvelopesForPeer(
    recipientFingerprint: string,
  ): Promise<DtnEnvelope[]> {
    return Array.from(this.dtnEnvelopes.values()).filter(
      (e) => e.recipientFingerprint === recipientFingerprint,
    );
  }

  async getAllDtnEnvelopes(): Promise<DtnEnvelope[]> {
    return Array.from(this.dtnEnvelopes.values());
  }

  async removeDtnEnvelope(id: string): Promise<void> {
    this.dtnEnvelopes.delete(id);
  }

  async purgeExpiredDtnEnvelopes(now = Date.now()): Promise<number> {
    let count = 0;
    for (const [id, env] of this.dtnEnvelopes.entries()) {
      if (env.expiresAt < now) {
        this.dtnEnvelopes.delete(id);
        count++;
      }
    }
    return count;
  }

  async saveRatchetSession(record: RatchetSessionRecord): Promise<void> {
    this.ratchetSessions.set(record.peerFingerprint, record);
  }

  async getRatchetSession(
    peerFingerprint: string,
  ): Promise<RatchetSessionRecord | null> {
    return this.ratchetSessions.get(peerFingerprint) ?? null;
  }

  async getAllRatchetSessions(): Promise<RatchetSessionRecord[]> {
    return Array.from(this.ratchetSessions.values());
  }

  async deleteRatchetSession(peerFingerprint: string): Promise<void> {
    this.ratchetSessions.delete(peerFingerprint);
  }

  async clearAll(): Promise<void> {
    this.identity = null;
    this.keystores.clear();
    this.contacts.clear();
    this.groups.clear();
    this.conversations.clear();
    this.messages.clear();
    this.outbox.clear();
    this.dtnEnvelopes.clear();
    this.ratchetSessions.clear();
  }
}
