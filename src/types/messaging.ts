/** Normalized chat client — WAHA HTTP, no Baileys. */
export interface SendTextContent {
  text: string;
  mentions?: string[];
}

export interface SendDocumentContent {
  document: Buffer;
  fileName: string;
  mimetype: string;
  caption?: string;
}

export type SendContent = SendTextContent | SendDocumentContent;

export interface SendOptions {
  quotedId?: string;
}

export interface SendResult {
  id?: string;
}

export interface GroupParticipant {
  id: string;
  admin?: string | null;
  notify?: string;
  name?: string;
  phoneNumber?: string;
  lid?: string;
}

export interface GroupMeta {
  id: string;
  subject: string;
  participants: GroupParticipant[];
}

export interface ChatClient {
  sendMessage(chatId: string, content: SendContent, options?: SendOptions): Promise<SendResult>;
  getUserPhone(): string;
  getUserLid(): string;
  isReady(): boolean;
  groupMetadata(chatId: string): Promise<GroupMeta>;
  groupFetchAllParticipating(): Promise<Record<string, { id?: string; subject?: string }>>;
}

export interface IncomingMention {
  jid: string;
  digits: string;
}

export interface IncomingMessage {
  id: string;
  chatId: string;
  senderJid: string;
  senderName: string;
  text: string;
  timestamp: number; // unix seconds
  fromMe: boolean;
  isGroup: boolean;
  mentions: IncomingMention[];
  quotedId?: string;
  quotedText?: string;
  quotedParticipant?: string;
  hasImage?: boolean;
  hasDocument?: boolean;
  hasVideo?: boolean;
  documentName?: string;
  /** Raw id for draft / bot echo tracking */
  raw?: unknown;
}
