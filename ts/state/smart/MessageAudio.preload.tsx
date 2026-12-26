// Copyright 2021 Signal Messenger, LLC
// SPDX-License-Identifier: AGPL-3.0-only
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { memo, useCallback } from 'react';
import { useSelector } from 'react-redux';

import { eligible } from '../../services/voiceNote/eligible.std.ts';
import { createTranscriber } from '../../services/voiceNote/transcribe.node.ts';
import type { StateType } from '../reducer.preload.ts';
import type { RenderingContextType } from '../../types/RenderingContext.d.ts';
import { MessageAudio } from '../../components/conversation/MessageAudio.dom.tsx';
import type { OwnProps as MessageAudioOwnProps } from '../../components/conversation/MessageAudio.dom.tsx';
import type { ActiveAudioPlayerStateType } from '../ducks/audioPlayer.preload.ts';
import {
  AudioPlayerContent,
  useAudioPlayerActions,
} from '../ducks/audioPlayer.preload.ts';
import {
  selectAudioPlayerActive,
  selectVoiceNoteAndConsecutive,
} from '../selectors/audioPlayer.preload.ts';
import { createLogger } from '../../logging/log.std.ts';
import { getConversationByIdSelector } from '../selectors/conversations.dom.ts';
import { getSelectedConversationId } from '../selectors/nav.std.ts';
import { useNavActions } from '../ducks/nav.std.ts';

const log = createLogger('MessageAudio');

// Only opt-in macOS packages include the helper.
const helper =
  process.platform === 'darwin' && process.resourcesPath
    ? join(process.resourcesPath, 'voice-note-asr')
    : undefined;
const transcribe =
  helper && existsSync(helper)
    ? createTranscriber(window.SignalContext.getPath('userData'), helper)
    : undefined;

export type Props = Omit<MessageAudioOwnProps, 'active' | 'onPlayMessage'> & {
  renderingContext: RenderingContextType;
};

export const SmartMessageAudio = memo(function SmartMessageAudio({
  renderingContext,
  ...props
}: Props) {
  const active = useSelector(selectAudioPlayerActive);
  const { loadVoiceNoteAudio, setIsPlaying, setPlaybackRate, setPosition } =
    useAudioPlayerActions();
  const { pushPanelForConversation } = useNavActions();

  const getVoiceNoteData = useSelector(selectVoiceNoteAndConsecutive);
  const getConversationById = useSelector(getConversationByIdSelector);
  const selectedConversationId = useSelector(getSelectedConversationId);

  const canTranscribe = useSelector((state: StateType) => {
    if (
      !transcribe ||
      renderingContext !== 'conversation/TimelineItem' ||
      !selectedConversationId ||
      props.attachment.pending ||
      props.attachment.isPermanentlyUndownloadable
    ) {
      return false;
    }
    const message = state.conversations.messagesLookup[props.id];
    const conversation = getConversationByIdSelector(state)(
      selectedConversationId
    );
    return (
      conversation?.acceptedMessageRequest &&
      !conversation.isBlocked &&
      message?.conversationId === selectedConversationId &&
      eligible(message, props.status, props.attachment.url)
    );
  });

  if (!selectedConversationId) {
    throw new Error('No selected conversation');
  }
  const playbackRate =
    getConversationById(selectedConversationId)?.voiceNotePlaybackRate ?? 1;

  const content = active?.content;

  const messageActive: ActiveAudioPlayerStateType | undefined =
    content &&
    AudioPlayerContent.isVoiceNote(content) &&
    content.current.id === props.id &&
    content.context === renderingContext
      ? active
      : undefined;

  const handlePlayMessage = useCallback(
    (id: string, position: number) => {
      const voiceNoteData = getVoiceNoteData(id);

      if (!voiceNoteData) {
        log.warn('SmartMessageAudio: voice note not found', {
          message: id,
        });
        return;
      }

      loadVoiceNoteAudio({
        voiceNoteData,
        position,
        context: renderingContext,
        playbackRate,
      });
    },
    [getVoiceNoteData, loadVoiceNoteAudio, renderingContext, playbackRate]
  );

  return (
    <MessageAudio
      transcribe={canTranscribe ? transcribe : undefined}
      active={messageActive}
      onPlayMessage={handlePlayMessage}
      setPlaybackRate={setPlaybackRate}
      setIsPlaying={setIsPlaying}
      setPosition={setPosition}
      pushPanelForConversation={pushPanelForConversation}
      {...props}
    />
  );
});
