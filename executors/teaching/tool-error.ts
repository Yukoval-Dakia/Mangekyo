import {
  createGuidedToolError, createToolError, formatToolErrorMessage, isToolError, TOOL_ERROR_CODES,
  type GuidedToolError, type ToolError, type ToolErrorCode, type ToolNext,
} from '@mangekyo/contracts/tool-error';

export {
  createGuidedToolError, createToolError, formatToolErrorMessage, isToolError, TOOL_ERROR_CODES,
  type GuidedToolError, type ToolError, type ToolErrorCode, type ToolNext,
};

export const learningToolError = (code: ToolErrorCode, field: string | undefined, message: string, next?: ToolNext): ToolError =>
  createToolError(code, message, {
    ...(field ? { field } : {}),
    ...(next ? { next: next.tool === 'search_workspace' ? { ...next, tool: 'search_learning' } : next } : {}),
    maxMessageLength: 320,
  });
