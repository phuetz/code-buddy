// MessageCard — top-level chat message renderer.
// Delegates block rendering to ContentBlockView and its sub-components.
import { useState, memo, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Copy, Check, Clock, XCircle, Code2, Star, Pencil, RefreshCw, Target } from 'lucide-react';
import type { Message, ContentBlock, ToolUseContent, ToolResultContent } from '../types';
import { ContentBlockView } from './message/ContentBlockView';
import { User } from 'lucide-react';
import { ActivityGroupBlock } from './message/ActivityGroupBlock';
import { detectArtifacts, type RenderableArtifact } from '../utils/artifact-detector';
import { useAppStore } from '../store';
import { ForkFromMessageButton } from './ForkFromMessageButton';
import { assistantDisplayText } from '../utils/assistant-text';

type TranslateFn = (key: string, opts?: Record<string, unknown>) => string;

/** Chip label for a detected artifact — descriptive for report/table, else title/kind. */
function artifactChipLabel(artifact: RenderableArtifact, t: TranslateFn): string {
  if (artifact.kind === 'report' && artifact.report) {
    return t('artifact.reportChip', { count: artifact.report.sources.length });
  }
  if (artifact.kind === 'table' && artifact.table) {
    return t('artifact.tableChip', {
      rows: artifact.table.rows.length,
      cols: artifact.table.headers.length,
    });
  }
  return artifact.title ?? t(`artifact.kind.${artifact.kind}`);
}

interface MessageCardProps {
  message: Message;
  isStreaming?: boolean;
  searchMatchState?: 'none' | 'match' | 'active';
  /** Called when user clicks the Edit button on their own message. */
  onEdit?: (message: Message, text: string) => void;
  /** Called when user clicks Regenerate on an assistant message. */
  onRegenerate?: (message: Message) => void;
}

export const MessageCard = memo(function MessageCard({
  message,
  isStreaming,
  searchMatchState = 'none',
  onEdit,
  onRegenerate,
}: MessageCardProps) {
  const { t } = useTranslation();
  const isUser = message.role === 'user';
  const isQueued = message.localStatus === 'queued';
  const isCancelled = message.localStatus === 'cancelled';
  const isSteer = message.metadata?.pendingIntent?.kind === 'steer';
  const activityDisplayMode = useAppStore(
    (s) => s.settings.chatActivityDisplayMode ?? 'compact_worklog'
  );
  const isTransparentStream = activityDisplayMode === 'transparent_stream';
  const rawContent = message.content as unknown;
  const contentBlocks = useMemo(
    () => (Array.isArray(rawContent)
      ? (rawContent as ContentBlock[])
      : [{ type: 'text', text: String(rawContent ?? '') } as ContentBlock])
      .filter(block => block && (block.type !== 'text' || typeof block.text === 'string')
        && (block.type !== 'thinking' || typeof block.thinking === 'string'))
      .map((block) => !isUser && block.type === 'text'
        ? { ...block, text: assistantDisplayText(block.text) }
        : block),
    [rawContent, isUser]
  );
  const [copied, setCopied] = useState(false);
  const showEmptyResponse = !isUser && !isStreaming && !contentBlocks.some((block) => {
    if (block.type === 'text') return Boolean(block.text.trim());
    if (block.type === 'thinking') return Boolean(block.thinking.trim());
    return true;
  });

  // Build a set of tool_result IDs that have a matching tool_use (for merging)
  const mergedResultIds = useMemo(() => {
    const ids = new Set<string>();
    for (const b of contentBlocks) {
      if (b.type === 'tool_use') {
        const tu = b as ToolUseContent;
        const result = contentBlocks.find(
          (r) => r.type === 'tool_result' && (r as ToolResultContent).toolUseId === tu.id
        );
        if (result) ids.add((result as ToolResultContent).toolUseId);
      }
    }
    return ids;
  }, [contentBlocks]);

  const { visibleBlocks, activityBlocks } = useMemo(() => {
    if (isUser) {
      return { visibleBlocks: contentBlocks, activityBlocks: [] as ContentBlock[] };
    }
    if (isTransparentStream) {
      return { visibleBlocks: contentBlocks, activityBlocks: [] as ContentBlock[] };
    }
    const activity: ContentBlock[] = [];
    const visible: ContentBlock[] = [];
    for (const block of contentBlocks) {
      const isMergedToolResult =
        block.type === 'tool_result' &&
        mergedResultIds.has((block as ToolResultContent).toolUseId);
      const isActivity =
        block.type === 'thinking' ||
        block.type === 'tool_use' ||
        (block.type === 'tool_result' && !isMergedToolResult);
      if (isActivity) {
        activity.push(block);
      } else if (!isMergedToolResult) {
        visible.push(block);
      }
    }
    return { visibleBlocks: visible, activityBlocks: activity };
  }, [contentBlocks, isTransparentStream, isUser, mergedResultIds]);

  // Extract text content for copying
  const getTextContent = () =>
    contentBlocks
      .filter((block) => block.type === 'text')
      .map((block) => (block as { type: 'text'; text: string }).text)
      .join('\n');

  // Phase 2 step 10: detect renderable artifacts in the combined text content.
  const setActiveArtifact = useAppStore((s) => s.setActiveArtifact);
  const detectedArtifacts = useMemo(() => {
    if (isUser) return [];
    const text = contentBlocks
      .filter((b) => b.type === 'text')
      .map((b) => (b as { type: 'text'; text: string }).text)
      .join('\n\n');
    return detectArtifacts(text);
  }, [contentBlocks, isUser]);

  const handleCopy = async () => {
    const text = getTextContent();
    if (text) {
      try {
        await navigator.clipboard.writeText(text);
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      } catch {
        // Clipboard unavailable
      }
    }
  };

  // Phase 3 step 4: bookmark toggle
  const activeSessionId = useAppStore((s) => s.activeSessionId);
  const activeProjectId = useAppStore((s) => s.activeProjectId);
  const bookmarkedMessageIds = useAppStore((s) => s.bookmarkedMessageIds);
  const toggleBookmarkedMessage = useAppStore((s) => s.toggleBookmarkedMessage);
  const [bookmarkFailed, setBookmarkFailed] = useState(false);
  const bookmarkPending = useRef(false);
  const isBookmarked = bookmarkedMessageIds.has(message.id);
  const handleToggleBookmark = async () => {
    if (isStreaming || bookmarkPending.current || !activeSessionId || activeSessionId !== message.sessionId || !window.electronAPI?.bookmarks?.toggle) return;
    const preview = getTextContent().slice(0, 500) ||
      t(isUser ? 'bookmarks.userMessage' : message.role === 'system' ? 'bookmarks.systemMessage' : 'bookmarks.assistantMessage');
    bookmarkPending.current = true;
    const result = await window.electronAPI.bookmarks.toggle({
      sessionId: activeSessionId,
      projectId: activeProjectId,
      messageId: message.id,
      preview,
      role: message.role,
    }).catch(() => null);
    bookmarkPending.current = false;
    if (useAppStore.getState().activeSessionId !== activeSessionId) return;
    setBookmarkFailed(!result || Boolean(result.error));
    if (result && !result.error) toggleBookmarkedMessage(message.id, result.bookmarked);
  };

  return (
    <div
      className={`animate-fade-in transition-all ${
        isUser ? 'py-6' : 'py-6 bg-black/[0.03] dark:bg-white/[0.03] w-full'
      } ${
        searchMatchState === 'active'
          ? 'ring-2 ring-accent/60 bg-accent/5'
          : searchMatchState === 'match'
            ? 'ring-1 ring-accent/30'
            : ''
      }`}
      id={`message-${message.id}`}
    >
      <div className="max-w-3xl mx-auto px-4 w-full flex justify-center">
        <div className="w-full">
          {bookmarkFailed && (
            <p role="alert" className="text-xs text-error">{t('bookmarks.writeFailed', 'Modification du favori impossible.')}</p>
          )}
          {isUser ? (
            <div className="flex items-start gap-4 justify-end group">
              <div className="mt-1 flex gap-1 flex-shrink-0 flex-row">
                {!isStreaming && (
                  <button
                    onClick={handleToggleBookmark}
                    className={`w-6 h-6 flex items-center justify-center rounded-md transition-all ${
                      isBookmarked
                        ? 'bg-warning/20 opacity-100'
                        : 'bg-transparent hover:bg-surface-active opacity-0 group-hover:opacity-100'
                    }`}
                    title={isBookmarked ? t('bookmarks.remove') : t('bookmarks.add')}
                  >
                    <Star
                      className={`w-3 h-3 ${
                        isBookmarked ? 'text-warning fill-warning' : 'text-text-muted'
                      }`}
                    />
                  </button>
                )}
                <button
                  onClick={handleCopy}
                  className="w-6 h-6 flex items-center justify-center rounded-md bg-transparent hover:bg-surface-active transition-all opacity-0 group-hover:opacity-100"
                  title={t('messageCard.copyMessage')}
                  data-testid={`message-copy-${message.id}`}
                >
                  {copied ? (
                    <Check className="w-3 h-3 text-success" />
                  ) : (
                    <Copy className="w-3 h-3 text-text-muted" />
                  )}
                </button>
                {onEdit && (
                  <button
                    onClick={() => onEdit(message, getTextContent())}
                    className="w-6 h-6 flex items-center justify-center rounded-md bg-transparent hover:bg-surface-active transition-all opacity-0 group-hover:opacity-100"
                    title={t('messageCard.editMessage', 'Edit & resend')}
                    data-testid={`message-edit-${message.id}`}
                  >
                    <Pencil className="w-3 h-3 text-text-muted" />
                  </button>
                )}
                {!isStreaming ? (
                  <ForkFromMessageButton
                    message={message}
                    className="flex h-6 w-6 items-center justify-center rounded-md bg-transparent opacity-0 transition-all hover:bg-surface-active group-hover:opacity-100"
                  />
                ) : null}
              </div>
              <div
                className={`max-w-[85%] min-w-0 break-words text-right ${
                  isQueued ? 'opacity-70' : ''
                } ${isCancelled ? 'opacity-60' : ''}`}
              >
                {isQueued && (
                  <div className="mb-1 flex items-center justify-end gap-1 text-[11px] text-text-muted">
                    <span>{t('messageCard.queued')}</span>
                    <Clock className="w-3 h-3" />
                  </div>
                )}
                {isCancelled && (
                  <div className="mb-1 flex items-center justify-end gap-1 text-[11px] text-text-muted">
                    <span>{t('messageCard.cancelled')}</span>
                    <XCircle className="w-3 h-3" />
                  </div>
                )}
                {isSteer && (
                  <div className="mb-1 flex items-center justify-end gap-1 text-[11px] text-text-muted">
                    <span>
                      {t(message.metadata?.pendingIntent?.status === 'queued_fallback'
                        ? 'messageCard.steerQueued' : 'messageCard.steerDelivered')}
                    </span>
                    <Target className="w-3 h-3" />
                  </div>
                )}
                {contentBlocks.length === 0 ? (
                  <span className="text-text-muted italic">{t('messageCard.emptyMessage')}</span>
                ) : (
                  contentBlocks.map((block, index) => (
                    <ContentBlockView
                      key={
                        'id' in block ? (block as { id: string }).id : `block-${block.type}-${index}`
                      }
                      block={block}
                      isUser={isUser}
                      isStreaming={isStreaming}
                    />
                  ))
                )}
              </div>
              <div className="w-8 h-8 rounded-full bg-surface-muted border border-border flex items-center justify-center flex-shrink-0 mt-1">
                <User className="w-4 h-4 text-text-secondary" />
              </div>
            </div>
          ) : (
            <div className="flex items-start gap-4 group/assistant relative">
              <div className="w-8 h-8 flex-shrink-0 rounded-full flex items-center justify-center bg-accent/10 border border-accent/20 mt-1">
                <img src="./logo.png" alt="AI" className="w-4 h-4 object-contain" onError={(e) => { e.currentTarget.style.display = 'none'; }} />
                <Code2 className="w-4 h-4 text-accent absolute" />
              </div>
              <div className="min-w-0 flex-1 space-y-1.5">
                <div className="absolute -left-10 top-1 flex flex-col gap-1">
                  {!isStreaming && (
                    <button
                      onClick={handleToggleBookmark}
                      className={`w-6 h-6 flex items-center justify-center rounded-md transition-all ${
                        isBookmarked
                          ? 'bg-warning/20 opacity-100'
                          : 'bg-transparent hover:bg-surface-active opacity-0 group-hover/assistant:opacity-100'
                      }`}
                      title={isBookmarked ? t('bookmarks.remove') : t('bookmarks.add')}
                    >
                      <Star
                        className={`w-3 h-3 ${
                          isBookmarked ? 'text-warning fill-warning' : 'text-text-muted'
                        }`}
                      />
                    </button>
                  )}
                  {!isStreaming && (
                    <button
                      onClick={handleCopy}
                      className="w-6 h-6 flex items-center justify-center rounded-md bg-transparent hover:bg-surface-active transition-all opacity-0 group-hover/assistant:opacity-100"
                      title={t('messageCard.copyMessage')}
                      data-testid={`message-copy-${message.id}`}
                    >
                      {copied ? (
                        <Check className="w-3 h-3 text-success" />
                      ) : (
                        <Copy className="w-3 h-3 text-text-muted" />
                      )}
                    </button>
                  )}
                  {onRegenerate && !isStreaming && (
                    <button
                      onClick={() => onRegenerate(message)}
                      className="w-6 h-6 flex items-center justify-center rounded-md bg-transparent hover:bg-surface-active transition-all opacity-0 group-hover/assistant:opacity-100"
                      title={t('messageCard.regenerate', 'Regenerate response')}
                      data-testid={`message-regenerate-${message.id}`}
                    >
                      <RefreshCw className="w-3 h-3 text-text-muted" />
                    </button>
                  )}
                  {!isStreaming ? (
                    <ForkFromMessageButton
                      message={message}
                      className="flex h-6 w-6 items-center justify-center rounded-md bg-transparent opacity-0 transition-all hover:bg-surface-active group-hover/assistant:opacity-100"
                    />
                  ) : null}
                </div>
                {showEmptyResponse && (
                  <p role="alert" className="text-text-secondary">
                    {t('messageCard.emptyResponse', 'The model returned an empty response. Retry or check the provider settings.')}
                  </p>
                )}
                {!showEmptyResponse && visibleBlocks.map((block, index) => (
                  <ContentBlockView
                    key={'id' in block ? (block as { id: string }).id : `block-${block.type}-${index}`}
                    block={block}
                    isUser={isUser}
                    isStreaming={isStreaming}
                    allBlocks={contentBlocks}
                    message={message}
                  />
                ))}
                {message.metadata?.interruption && (
                  <p
                    className="text-xs italic text-text-muted"
                    data-testid={`message-interrupted-${message.id}`}
                  >
                    {t('messageCard.interrupted', 'Response stopped. The text above is what was received.')}
                  </p>
                )}
                {activityBlocks.length > 0 && (
                  <ActivityGroupBlock
                    blocks={activityBlocks}
                    allBlocks={contentBlocks}
                    message={message}
                    isStreaming={isStreaming}
                  />
                )}
                {detectedArtifacts.length > 0 && (
                  <div className="flex flex-wrap gap-2 pt-1">
                    {detectedArtifacts.map((artifact) => (
                      <button
                        key={artifact.id}
                        onClick={() =>
                          setActiveArtifact({
                            id: artifact.id,
                            kind: artifact.kind,
                            language: artifact.language,
                            source: artifact.source,
                            title: artifact.title,
                            report: artifact.report,
                            table: artifact.table,
                          })
                        }
                        className="flex items-center gap-1.5 px-3 py-1.5 text-[11px] bg-surface hover:bg-surface-hover border border-border rounded-lg transition-colors group"
                        title={t('artifact.openPanel')}
                      >
                        <Code2 size={12} className="text-accent" />
                        <span className="text-text-primary font-medium">
                          {artifactChipLabel(artifact, t)}
                        </span>
                        <span className="text-text-muted uppercase text-[9px]">{artifact.kind}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
});
