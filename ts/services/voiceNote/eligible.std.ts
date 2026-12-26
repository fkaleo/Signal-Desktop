// Copyright 2026 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only

import type { ReadonlyMessageAttributesType } from '../../model-types.std.ts';
import type { MessageStatusType } from '../../types/message/MessageStatus.std.ts';
import { isVoiceMessage, isAudio } from '../../util/Attachment.std.ts';
import { getLocalAttachmentUrl } from '../../util/getLocalAttachmentUrl.std.ts';
import { calculateExpirationTimestamp } from '../../util/expirationTimer.std.ts';

type Message = Pick<
  ReadonlyMessageAttributesType,
  | 'type'
  | 'attachments'
  | 'deletedForEveryone'
  | 'isErased'
  | 'isViewOnce'
  | 'messageTimer'
  | 'expireTimer'
  | 'expirationStartTimestamp'
  | 'errors'
>;

// Match the live timeline record, not a quote, preview, edit or partial download.
export function eligible(
  message: Message,
  status: MessageStatusType | undefined,
  url: string | undefined
): boolean {
  if (
    message.deletedForEveryone ||
    message.isErased ||
    message.isViewOnce ||
    message.messageTimer ||
    message.errors?.length ||
    (message.type !== 'incoming' && message.type !== 'outgoing') ||
    (message.type === 'outgoing' &&
      status !== 'sent' &&
      status !== 'delivered' &&
      status !== 'read' &&
      status !== 'viewed')
  ) {
    return false;
  }

  if (message.expireTimer) {
    const expiry = calculateExpirationTimestamp(message);
    if (!expiry || expiry <= Date.now()) {
      return false;
    }
  }

  const attachment = message.attachments?.[0];
  return Boolean(
    attachment &&
    message.attachments?.length === 1 &&
    isAudio(message.attachments) &&
    isVoiceMessage(attachment) &&
    attachment.version === 2 &&
    attachment.localKey &&
    attachment.path &&
    !attachment.pending &&
    !attachment.error &&
    !attachment.wasTooBig &&
    !attachment.copied &&
    !attachment.backfillError &&
    url === getLocalAttachmentUrl(attachment)
  );
}
