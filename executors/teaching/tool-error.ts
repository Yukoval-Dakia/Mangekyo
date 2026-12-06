import {
  createGuidedToolError,
  createToolError,
  formatToolErrorMessage,
  isToolError,
  TOOL_ERROR_CODES,
  type GuidedToolError,
  type ToolError,
  type ToolErrorCode,
  type ToolNext,
} from '@mangekyo/contracts/tool-error';

export {
  createGuidedToolError,
  createToolError,
  formatToolErrorMessage,
  isToolError,
  TOOL_ERROR_CODES,
  type GuidedToolError,
  type ToolError,
  type ToolErrorCode,
  type ToolNext,
};

export function learningToolError(
  code: ToolErrorCode,
  field: string | undefined,
  message: string,
  next?: ToolNext,
): ToolError {
  return createToolError(code, message, {
    ...(field ? { field } : {}),
    ...(next ? { next } : {}),
    maxMessageLength: 320,
  });
}
