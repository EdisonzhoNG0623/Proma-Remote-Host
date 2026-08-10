// GENERATED from packages/protocol/schema/v1/remote-host.schema.json. DO NOT EDIT.
// Schema SHA-256: 76c407b222a59e6eaecce4a95ae7f8c766944d39e335f4b0adeb07a6c84f8c45

export const REMOTE_HOST_PROTOCOL_VERSION = 1 as const
export const REMOTE_HOST_PROJECTS_ROOT = '/opt/ai/projects' as const
export const REMOTE_HOST_SCHEMA_SHA256 = '76c407b222a59e6eaecce4a95ae7f8c766944d39e335f4b0adeb07a6c84f8c45' as const
export const REMOTE_HOST_SCHEMA: Readonly<Record<string, unknown>> = {
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://proma.cool/schemas/remote-host/v1/remote-host.schema.json",
  "title": "RemoteHostWireContract",
  "description": "Proma Remote Host protocol v1 canonical wire schema.",
  "oneOf": [
    {
      "$ref": "#/$defs/RemoteHostHello"
    },
    {
      "$ref": "#/$defs/RemoteHostTarget"
    },
    {
      "$ref": "#/$defs/RemoteSessionBinding"
    },
    {
      "$ref": "#/$defs/RemoteSnapshotResponse"
    },
    {
      "$ref": "#/$defs/RemoteHostEvent"
    },
    {
      "$ref": "#/$defs/RemoteTurnRequest"
    },
    {
      "$ref": "#/$defs/RemoteTurnStatus"
    },
    {
      "$ref": "#/$defs/RemoteInteractionRequest"
    },
    {
      "$ref": "#/$defs/RemoteInteractionResponse"
    },
    {
      "$ref": "#/$defs/RemoteHostError"
    }
  ],
  "$defs": {
    "Identifier": {
      "type": "string",
      "minLength": 1,
      "maxLength": 200
    },
    "Timestamp": {
      "type": "string",
      "minLength": 1,
      "maxLength": 64
    },
    "Sha256": {
      "type": "string",
      "pattern": "^[a-f0-9]{64}$"
    },
    "RemoteRuntimeKind": {
      "type": "string",
      "enum": [
        "pi",
        "claude-code",
        "codex"
      ]
    },
    "RemoteAdapterMode": {
      "type": "string",
      "enum": [
        "pi-sdk",
        "claude-agent-sdk",
        "codex-app-server"
      ]
    },
    "RemoteRuntimeFeatureSet": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "history",
        "streaming",
        "approvals",
        "questions",
        "interrupt",
        "imageInput",
        "fileInput"
      ],
      "properties": {
        "history": {
          "type": "boolean"
        },
        "streaming": {
          "type": "boolean"
        },
        "approvals": {
          "type": "boolean"
        },
        "questions": {
          "type": "boolean"
        },
        "interrupt": {
          "type": "boolean"
        },
        "imageInput": {
          "type": "boolean"
        },
        "fileInput": {
          "type": "boolean"
        }
      }
    },
    "RemoteRuntimeCapability": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "runtimeKind",
        "adapterMode",
        "version",
        "digest",
        "available",
        "features"
      ],
      "properties": {
        "runtimeKind": {
          "$ref": "#/$defs/RemoteRuntimeKind"
        },
        "adapterMode": {
          "$ref": "#/$defs/RemoteAdapterMode"
        },
        "version": {
          "type": "string",
          "minLength": 1,
          "maxLength": 100
        },
        "digest": {
          "$ref": "#/$defs/Sha256"
        },
        "available": {
          "type": "boolean"
        },
        "unavailableReason": {
          "type": "string",
          "maxLength": 500
        },
        "features": {
          "$ref": "#/$defs/RemoteRuntimeFeatureSet"
        }
      }
    },
    "RemoteHostHello": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "protocol",
        "hostVersion",
        "protocolSchemaSha256",
        "minReaderVersion",
        "instanceId",
        "bootId",
        "platform",
        "deployment",
        "projectRoot",
        "runtimes",
        "limits"
      ],
      "properties": {
        "protocol": {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "min",
            "max"
          ],
          "properties": {
            "min": {
              "const": 1
            },
            "max": {
              "const": 1
            }
          }
        },
        "hostVersion": {
          "type": "string",
          "minLength": 1,
          "maxLength": 100
        },
        "protocolSchemaSha256": {
          "$ref": "#/$defs/Sha256"
        },
        "minReaderVersion": {
          "type": "string",
          "minLength": 1,
          "maxLength": 100
        },
        "instanceId": {
          "$ref": "#/$defs/Identifier"
        },
        "bootId": {
          "$ref": "#/$defs/Identifier"
        },
        "platform": {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "os",
            "arch",
            "node"
          ],
          "properties": {
            "os": {
              "const": "linux"
            },
            "arch": {
              "type": "string",
              "enum": [
                "x64",
                "arm64"
              ]
            },
            "node": {
              "type": "string",
              "minLength": 1,
              "maxLength": 100
            },
            "libc": {
              "type": "string",
              "maxLength": 100
            }
          }
        },
        "deployment": {
          "oneOf": [
            {
              "type": "object",
              "additionalProperties": false,
              "required": [
                "mode",
                "productionReady"
              ],
              "properties": {
                "mode": {
                  "const": "production"
                },
                "productionReady": {
                  "type": "boolean"
                }
              }
            },
            {
              "type": "object",
              "additionalProperties": false,
              "required": [
                "mode",
                "productionReady"
              ],
              "properties": {
                "mode": {
                  "const": "unsafe-dev-same-uid"
                },
                "productionReady": {
                  "const": false
                }
              }
            }
          ]
        },
        "projectRoot": {
          "const": "/opt/ai/projects"
        },
        "runtimes": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/RemoteRuntimeCapability"
          },
          "maxItems": 3
        },
        "limits": {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "maxAttachmentBytes",
            "maxTurnAttachmentBytes",
            "maxTextFileBytes",
            "replayEvents"
          ],
          "properties": {
            "maxAttachmentBytes": {
              "type": "integer",
              "minimum": 1
            },
            "maxTurnAttachmentBytes": {
              "type": "integer",
              "minimum": 1
            },
            "maxTextFileBytes": {
              "type": "integer",
              "minimum": 1
            },
            "replayEvents": {
              "type": "integer",
              "minimum": 1
            }
          }
        }
      }
    },
    "RemoteHostTarget": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "id",
        "name",
        "transport",
        "ssh",
        "hasBearerCredential"
      ],
      "properties": {
        "id": {
          "$ref": "#/$defs/Identifier"
        },
        "name": {
          "type": "string",
          "minLength": 1,
          "maxLength": 100
        },
        "transport": {
          "const": "ssh"
        },
        "ssh": {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "host",
            "port",
            "username",
            "remoteHostPort"
          ],
          "properties": {
            "host": {
              "type": "string",
              "minLength": 1,
              "maxLength": 255
            },
            "port": {
              "type": "integer",
              "minimum": 1,
              "maximum": 65535
            },
            "username": {
              "type": "string",
              "minLength": 1,
              "maxLength": 100
            },
            "remoteHostPort": {
              "type": "integer",
              "minimum": 1,
              "maximum": 65535
            }
          }
        },
        "hasBearerCredential": {
          "type": "boolean"
        },
        "lastHello": {
          "$ref": "#/$defs/RemoteHostHello"
        }
      }
    },
    "RemoteSessionBinding": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "targetId",
        "runtimeKind",
        "adapterMode",
        "projectId",
        "hostSessionId"
      ],
      "properties": {
        "targetId": {
          "$ref": "#/$defs/Identifier"
        },
        "runtimeKind": {
          "$ref": "#/$defs/RemoteRuntimeKind"
        },
        "adapterMode": {
          "$ref": "#/$defs/RemoteAdapterMode"
        },
        "projectId": {
          "$ref": "#/$defs/Identifier"
        },
        "hostSessionId": {
          "$ref": "#/$defs/Identifier"
        }
      }
    },
    "RemoteTurnAttachment": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "blobId",
        "kind",
        "name",
        "mimeType",
        "size",
        "sha256"
      ],
      "properties": {
        "blobId": {
          "$ref": "#/$defs/Identifier"
        },
        "kind": {
          "type": "string",
          "enum": [
            "image",
            "file"
          ]
        },
        "name": {
          "type": "string",
          "minLength": 1,
          "maxLength": 255
        },
        "mimeType": {
          "type": "string",
          "minLength": 1,
          "maxLength": 255
        },
        "size": {
          "type": "integer",
          "minimum": 0
        },
        "sha256": {
          "$ref": "#/$defs/Sha256"
        }
      }
    },
    "RemoteTurnRequest": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "clientTurnId",
        "requestDigest",
        "text",
        "attachments"
      ],
      "properties": {
        "clientTurnId": {
          "$ref": "#/$defs/Identifier"
        },
        "requestDigest": {
          "$ref": "#/$defs/Sha256"
        },
        "text": {
          "type": "string",
          "maxLength": 1000000
        },
        "attachments": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/RemoteTurnAttachment"
          },
          "maxItems": 100
        }
      }
    },
    "RemoteTurnStatus": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "clientTurnId",
        "turnId",
        "state",
        "requestDigest",
        "updatedAt"
      ],
      "properties": {
        "clientTurnId": {
          "$ref": "#/$defs/Identifier"
        },
        "turnId": {
          "$ref": "#/$defs/Identifier"
        },
        "state": {
          "type": "string",
          "enum": [
            "prepared",
            "accepted",
            "dispatching",
            "started",
            "completed",
            "failed",
            "interrupted",
            "unknown"
          ]
        },
        "requestDigest": {
          "$ref": "#/$defs/Sha256"
        },
        "updatedAt": {
          "$ref": "#/$defs/Timestamp"
        },
        "error": {
          "$ref": "#/$defs/RemoteHostError"
        }
      }
    },
    "RemoteInteractionOption": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "id",
        "label"
      ],
      "properties": {
        "id": {
          "$ref": "#/$defs/Identifier"
        },
        "label": {
          "type": "string",
          "minLength": 1,
          "maxLength": 500
        },
        "description": {
          "type": "string",
          "maxLength": 2000
        }
      }
    },
    "RemoteInteractionRequest": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "interactionId",
        "sessionId",
        "turnId",
        "workerGeneration",
        "kind",
        "prompt",
        "options",
        "requestedAt"
      ],
      "properties": {
        "interactionId": {
          "$ref": "#/$defs/Identifier"
        },
        "sessionId": {
          "$ref": "#/$defs/Identifier"
        },
        "turnId": {
          "$ref": "#/$defs/Identifier"
        },
        "workerGeneration": {
          "type": "integer",
          "minimum": 0
        },
        "kind": {
          "type": "string",
          "enum": [
            "approval",
            "question",
            "permission"
          ]
        },
        "prompt": {
          "type": "string",
          "minLength": 1,
          "maxLength": 10000
        },
        "options": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/RemoteInteractionOption"
          },
          "maxItems": 100
        },
        "requestedAt": {
          "$ref": "#/$defs/Timestamp"
        }
      }
    },
    "RemoteInteractionResponse": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "interactionId",
        "workerGeneration",
        "status",
        "respondedAt"
      ],
      "properties": {
        "interactionId": {
          "$ref": "#/$defs/Identifier"
        },
        "workerGeneration": {
          "type": "integer",
          "minimum": 0
        },
        "status": {
          "type": "string",
          "enum": [
            "allowed",
            "denied",
            "answered",
            "stale",
            "timed_out"
          ]
        },
        "optionId": {
          "$ref": "#/$defs/Identifier"
        },
        "answer": {
          "type": "string",
          "maxLength": 10000
        },
        "respondedAt": {
          "$ref": "#/$defs/Timestamp"
        }
      }
    },
    "RemoteHostError": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "code",
        "message",
        "retryable"
      ],
      "properties": {
        "code": {
          "type": "string",
          "minLength": 1,
          "maxLength": 100
        },
        "message": {
          "type": "string",
          "minLength": 1,
          "maxLength": 4000
        },
        "retryable": {
          "type": "boolean"
        },
        "details": {
          "type": "object",
          "additionalProperties": true
        }
      }
    },
    "RemoteSnapshotItem": {
      "oneOf": [
        {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "kind",
            "id",
            "turnId",
            "text"
          ],
          "properties": {
            "kind": {
              "const": "user"
            },
            "id": {
              "$ref": "#/$defs/Identifier"
            },
            "turnId": {
              "$ref": "#/$defs/Identifier"
            },
            "text": {
              "type": "string"
            }
          }
        },
        {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "kind",
            "id",
            "turnId",
            "text"
          ],
          "properties": {
            "kind": {
              "const": "assistant"
            },
            "id": {
              "$ref": "#/$defs/Identifier"
            },
            "turnId": {
              "$ref": "#/$defs/Identifier"
            },
            "text": {
              "type": "string"
            }
          }
        },
        {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "kind",
            "id",
            "turnId",
            "text"
          ],
          "properties": {
            "kind": {
              "const": "thinking"
            },
            "id": {
              "$ref": "#/$defs/Identifier"
            },
            "turnId": {
              "$ref": "#/$defs/Identifier"
            },
            "text": {
              "type": "string"
            }
          }
        },
        {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "kind",
            "id",
            "turnId",
            "name",
            "state"
          ],
          "properties": {
            "kind": {
              "const": "tool"
            },
            "id": {
              "$ref": "#/$defs/Identifier"
            },
            "turnId": {
              "$ref": "#/$defs/Identifier"
            },
            "name": {
              "type": "string",
              "minLength": 1,
              "maxLength": 500
            },
            "state": {
              "type": "string",
              "enum": [
                "started",
                "running",
                "completed",
                "failed"
              ]
            },
            "input": {},
            "output": {},
            "isError": {
              "type": "boolean"
            }
          }
        },
        {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "kind",
            "id",
            "turnId",
            "interaction"
          ],
          "properties": {
            "kind": {
              "const": "interaction"
            },
            "id": {
              "$ref": "#/$defs/Identifier"
            },
            "turnId": {
              "$ref": "#/$defs/Identifier"
            },
            "interaction": {
              "$ref": "#/$defs/RemoteInteractionRequest"
            }
          }
        },
        {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "kind",
            "id",
            "severity",
            "code",
            "message"
          ],
          "properties": {
            "kind": {
              "const": "diagnostic"
            },
            "id": {
              "$ref": "#/$defs/Identifier"
            },
            "severity": {
              "type": "string",
              "enum": [
                "info",
                "warning",
                "error"
              ]
            },
            "code": {
              "type": "string",
              "minLength": 1,
              "maxLength": 100
            },
            "message": {
              "type": "string",
              "minLength": 1,
              "maxLength": 4000
            }
          }
        }
      ]
    },
    "RemoteSessionSnapshot": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "schemaVersion",
        "minReaderVersion",
        "sessionId",
        "runtimeKind",
        "projectId",
        "items",
        "pendingInteractions",
        "turns",
        "updatedAt"
      ],
      "properties": {
        "schemaVersion": {
          "const": 1
        },
        "minReaderVersion": {
          "type": "string",
          "minLength": 1,
          "maxLength": 100
        },
        "sessionId": {
          "$ref": "#/$defs/Identifier"
        },
        "runtimeKind": {
          "$ref": "#/$defs/RemoteRuntimeKind"
        },
        "projectId": {
          "$ref": "#/$defs/Identifier"
        },
        "items": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/RemoteSnapshotItem"
          }
        },
        "pendingInteractions": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/RemoteInteractionRequest"
          }
        },
        "turns": {
          "type": "array",
          "items": {
            "$ref": "#/$defs/RemoteTurnStatus"
          }
        },
        "updatedAt": {
          "$ref": "#/$defs/Timestamp"
        }
      }
    },
    "RemoteSnapshotResponse": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "snapshot",
        "tailCursor"
      ],
      "properties": {
        "snapshot": {
          "$ref": "#/$defs/RemoteSessionSnapshot"
        },
        "tailCursor": {
          "type": "string",
          "minLength": 1,
          "maxLength": 1000
        }
      }
    },
    "SessionEventBase": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "protocolVersion",
        "scope",
        "sessionId",
        "cursor",
        "eventId",
        "occurredAt"
      ],
      "properties": {
        "protocolVersion": {
          "const": 1
        },
        "scope": {
          "const": "session"
        },
        "sessionId": {
          "$ref": "#/$defs/Identifier"
        },
        "turnId": {
          "$ref": "#/$defs/Identifier"
        },
        "cursor": {
          "type": "string",
          "minLength": 1,
          "maxLength": 1000
        },
        "eventId": {
          "$ref": "#/$defs/Identifier"
        },
        "occurredAt": {
          "$ref": "#/$defs/Timestamp"
        }
      }
    },
    "TurnLifecycleEvent": {
      "allOf": [
        {
          "$ref": "#/$defs/SessionEventBase"
        },
        {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "type",
            "payload"
          ],
          "properties": {
            "type": {
              "type": "string",
              "enum": [
                "turn.accepted",
                "turn.started",
                "turn.completed",
                "turn.interrupted"
              ]
            },
            "payload": {
              "$ref": "#/$defs/RemoteTurnStatus"
            }
          }
        }
      ]
    },
    "TurnFailedEvent": {
      "allOf": [
        {
          "$ref": "#/$defs/SessionEventBase"
        },
        {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "type",
            "payload"
          ],
          "properties": {
            "type": {
              "const": "turn.failed"
            },
            "payload": {
              "$ref": "#/$defs/RemoteHostError"
            }
          }
        }
      ]
    },
    "TextDeltaEvent": {
      "allOf": [
        {
          "$ref": "#/$defs/SessionEventBase"
        },
        {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "type",
            "payload"
          ],
          "properties": {
            "type": {
              "type": "string",
              "enum": [
                "assistant.delta",
                "thinking.delta"
              ]
            },
            "payload": {
              "type": "object",
              "additionalProperties": false,
              "required": [
                "itemId",
                "delta"
              ],
              "properties": {
                "itemId": {
                  "$ref": "#/$defs/Identifier"
                },
                "delta": {
                  "type": "string"
                }
              }
            }
          }
        }
      ]
    },
    "TextCompletedEvent": {
      "allOf": [
        {
          "$ref": "#/$defs/SessionEventBase"
        },
        {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "type",
            "payload"
          ],
          "properties": {
            "type": {
              "type": "string",
              "enum": [
                "assistant.completed",
                "thinking.completed"
              ]
            },
            "payload": {
              "type": "object",
              "additionalProperties": false,
              "required": [
                "itemId",
                "text"
              ],
              "properties": {
                "itemId": {
                  "$ref": "#/$defs/Identifier"
                },
                "text": {
                  "type": "string"
                }
              }
            }
          }
        }
      ]
    },
    "ToolLifecycleEvent": {
      "allOf": [
        {
          "$ref": "#/$defs/SessionEventBase"
        },
        {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "type",
            "payload"
          ],
          "properties": {
            "type": {
              "type": "string",
              "enum": [
                "tool.started",
                "tool.progress",
                "tool.completed"
              ]
            },
            "payload": {
              "type": "object",
              "additionalProperties": false,
              "required": [
                "itemId",
                "name",
                "state"
              ],
              "properties": {
                "itemId": {
                  "$ref": "#/$defs/Identifier"
                },
                "name": {
                  "type": "string",
                  "minLength": 1,
                  "maxLength": 500
                },
                "state": {
                  "type": "string",
                  "enum": [
                    "started",
                    "running",
                    "completed",
                    "failed"
                  ]
                },
                "input": {},
                "output": {},
                "isError": {
                  "type": "boolean"
                }
              }
            }
          }
        }
      ]
    },
    "InteractionRequestedEvent": {
      "allOf": [
        {
          "$ref": "#/$defs/SessionEventBase"
        },
        {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "type",
            "payload"
          ],
          "properties": {
            "type": {
              "const": "interaction.requested"
            },
            "payload": {
              "$ref": "#/$defs/RemoteInteractionRequest"
            }
          }
        }
      ]
    },
    "InteractionResolvedEvent": {
      "allOf": [
        {
          "$ref": "#/$defs/SessionEventBase"
        },
        {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "type",
            "payload"
          ],
          "properties": {
            "type": {
              "const": "interaction.resolved"
            },
            "payload": {
              "$ref": "#/$defs/RemoteInteractionResponse"
            }
          }
        }
      ]
    },
    "PlanUpdatedEvent": {
      "allOf": [
        {
          "$ref": "#/$defs/SessionEventBase"
        },
        {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "type",
            "payload"
          ],
          "properties": {
            "type": {
              "const": "plan.updated"
            },
            "payload": {
              "type": "object",
              "additionalProperties": false,
              "required": [
                "items"
              ],
              "properties": {
                "items": {
                  "type": "array",
                  "items": {
                    "type": "object",
                    "additionalProperties": false,
                    "required": [
                      "text",
                      "status"
                    ],
                    "properties": {
                      "text": {
                        "type": "string",
                        "maxLength": 4000
                      },
                      "status": {
                        "type": "string",
                        "enum": [
                          "pending",
                          "in_progress",
                          "completed"
                        ]
                      }
                    }
                  }
                }
              }
            }
          }
        }
      ]
    },
    "UsageUpdatedEvent": {
      "allOf": [
        {
          "$ref": "#/$defs/SessionEventBase"
        },
        {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "type",
            "payload"
          ],
          "properties": {
            "type": {
              "const": "usage.updated"
            },
            "payload": {
              "type": "object",
              "additionalProperties": false,
              "required": [
                "inputTokens",
                "outputTokens"
              ],
              "properties": {
                "inputTokens": {
                  "type": "integer",
                  "minimum": 0
                },
                "outputTokens": {
                  "type": "integer",
                  "minimum": 0
                },
                "costUsd": {
                  "type": "number",
                  "minimum": 0
                }
              }
            }
          }
        }
      ]
    },
    "DiagnosticEvent": {
      "allOf": [
        {
          "$ref": "#/$defs/SessionEventBase"
        },
        {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "type",
            "payload"
          ],
          "properties": {
            "type": {
              "const": "diagnostic"
            },
            "payload": {
              "type": "object",
              "additionalProperties": false,
              "required": [
                "severity",
                "code",
                "message"
              ],
              "properties": {
                "severity": {
                  "type": "string",
                  "enum": [
                    "info",
                    "warning",
                    "error"
                  ]
                },
                "code": {
                  "type": "string",
                  "minLength": 1,
                  "maxLength": 100
                },
                "message": {
                  "type": "string",
                  "minLength": 1,
                  "maxLength": 4000
                }
              }
            }
          }
        }
      ]
    },
    "ProjectChangedEvent": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "protocolVersion",
        "scope",
        "projectId",
        "cursor",
        "eventId",
        "occurredAt",
        "type",
        "payload"
      ],
      "properties": {
        "protocolVersion": {
          "const": 1
        },
        "scope": {
          "const": "project"
        },
        "projectId": {
          "$ref": "#/$defs/Identifier"
        },
        "cursor": {
          "type": "string",
          "minLength": 1,
          "maxLength": 1000
        },
        "eventId": {
          "$ref": "#/$defs/Identifier"
        },
        "occurredAt": {
          "$ref": "#/$defs/Timestamp"
        },
        "type": {
          "const": "project.changed"
        },
        "payload": {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "paths",
            "overflow"
          ],
          "properties": {
            "paths": {
              "type": "array",
              "items": {
                "type": "string",
                "minLength": 1,
                "maxLength": 4096
              },
              "maxItems": 10000
            },
            "overflow": {
              "type": "boolean"
            }
          }
        }
      }
    },
    "RemoteHostEvent": {
      "oneOf": [
        {
          "$ref": "#/$defs/TurnLifecycleEvent"
        },
        {
          "$ref": "#/$defs/TurnFailedEvent"
        },
        {
          "$ref": "#/$defs/TextDeltaEvent"
        },
        {
          "$ref": "#/$defs/TextCompletedEvent"
        },
        {
          "$ref": "#/$defs/ToolLifecycleEvent"
        },
        {
          "$ref": "#/$defs/InteractionRequestedEvent"
        },
        {
          "$ref": "#/$defs/InteractionResolvedEvent"
        },
        {
          "$ref": "#/$defs/PlanUpdatedEvent"
        },
        {
          "$ref": "#/$defs/UsageUpdatedEvent"
        },
        {
          "$ref": "#/$defs/DiagnosticEvent"
        },
        {
          "$ref": "#/$defs/ProjectChangedEvent"
        }
      ]
    }
  }
}

/**
 * Proma Remote Host protocol v1 canonical wire schema.
 */
export type RemoteHostWireContract =
  | RemoteHostHello
  | RemoteHostTarget
  | RemoteSessionBinding
  | RemoteSnapshotResponse
  | RemoteHostEvent
  | RemoteTurnRequest
  | RemoteTurnStatus
  | RemoteInteractionRequest
  | RemoteInteractionResponse
  | RemoteHostError
export type Sha256 = string
export type Identifier = string
export type RemoteRuntimeKind = 'pi' | 'claude-code' | 'codex'
export type RemoteAdapterMode = 'pi-sdk' | 'claude-agent-sdk' | 'codex-app-server'
export type RemoteSnapshotItem =
  | {
      kind: 'user'
      id: Identifier
      turnId: Identifier
      text: string
    }
  | {
      kind: 'assistant'
      id: Identifier
      turnId: Identifier
      text: string
    }
  | {
      kind: 'thinking'
      id: Identifier
      turnId: Identifier
      text: string
    }
  | {
      kind: 'tool'
      id: Identifier
      turnId: Identifier
      name: string
      state: 'started' | 'running' | 'completed' | 'failed'
      input?: any
      output?: any
      isError?: boolean
    }
  | {
      kind: 'interaction'
      id: Identifier
      turnId: Identifier
      interaction: RemoteInteractionRequest
    }
  | {
      kind: 'diagnostic'
      id: Identifier
      severity: 'info' | 'warning' | 'error'
      code: string
      message: string
    }
export type Timestamp = string
export type RemoteHostEvent =
  | TurnLifecycleEvent
  | TurnFailedEvent
  | TextDeltaEvent
  | TextCompletedEvent
  | ToolLifecycleEvent
  | InteractionRequestedEvent
  | InteractionResolvedEvent
  | PlanUpdatedEvent
  | UsageUpdatedEvent
  | DiagnosticEvent
  | ProjectChangedEvent
export type TurnLifecycleEvent = SessionEventBase & {
  type: 'turn.accepted' | 'turn.started' | 'turn.completed' | 'turn.interrupted'
  payload: RemoteTurnStatus
}
export type TurnFailedEvent = SessionEventBase & {
  type: 'turn.failed'
  payload: RemoteHostError
}
export type TextDeltaEvent = SessionEventBase & {
  type: 'assistant.delta' | 'thinking.delta'
  payload: {
    itemId: Identifier
    delta: string
  }
}
export type TextCompletedEvent = SessionEventBase & {
  type: 'assistant.completed' | 'thinking.completed'
  payload: {
    itemId: Identifier
    text: string
  }
}
export type ToolLifecycleEvent = SessionEventBase & {
  type: 'tool.started' | 'tool.progress' | 'tool.completed'
  payload: {
    itemId: Identifier
    name: string
    state: 'started' | 'running' | 'completed' | 'failed'
    input?: any
    output?: any
    isError?: boolean
  }
}
export type InteractionRequestedEvent = SessionEventBase & {
  type: 'interaction.requested'
  payload: RemoteInteractionRequest
}
export type InteractionResolvedEvent = SessionEventBase & {
  type: 'interaction.resolved'
  payload: RemoteInteractionResponse
}
export type PlanUpdatedEvent = SessionEventBase & {
  type: 'plan.updated'
  payload: {
    items: {
      text: string
      status: 'pending' | 'in_progress' | 'completed'
    }[]
  }
}
export type UsageUpdatedEvent = SessionEventBase & {
  type: 'usage.updated'
  payload: {
    inputTokens: number
    outputTokens: number
    costUsd?: number
  }
}
export type DiagnosticEvent = SessionEventBase & {
  type: 'diagnostic'
  payload: {
    severity: 'info' | 'warning' | 'error'
    code: string
    message: string
  }
}

export interface RemoteHostHello {
  protocol: {
    min: 1
    max: 1
  }
  hostVersion: string
  protocolSchemaSha256: Sha256
  minReaderVersion: string
  instanceId: Identifier
  bootId: Identifier
  platform: {
    os: 'linux'
    arch: 'x64' | 'arm64'
    node: string
    libc?: string
  }
  deployment:
    | {
        mode: 'production'
        productionReady: boolean
      }
    | {
        mode: 'unsafe-dev-same-uid'
        productionReady: false
      }
  projectRoot: '/opt/ai/projects'
  /**
   * @maxItems 3
   */
  runtimes:
    | []
    | [RemoteRuntimeCapability]
    | [RemoteRuntimeCapability, RemoteRuntimeCapability]
    | [RemoteRuntimeCapability, RemoteRuntimeCapability, RemoteRuntimeCapability]
  limits: {
    maxAttachmentBytes: number
    maxTurnAttachmentBytes: number
    maxTextFileBytes: number
    replayEvents: number
  }
}
export interface RemoteRuntimeCapability {
  runtimeKind: RemoteRuntimeKind
  adapterMode: RemoteAdapterMode
  version: string
  digest: Sha256
  available: boolean
  unavailableReason?: string
  features: RemoteRuntimeFeatureSet
}
export interface RemoteRuntimeFeatureSet {
  history: boolean
  streaming: boolean
  approvals: boolean
  questions: boolean
  interrupt: boolean
  imageInput: boolean
  fileInput: boolean
}
export interface RemoteHostTarget {
  id: Identifier
  name: string
  transport: 'ssh'
  ssh: {
    host: string
    port: number
    username: string
    remoteHostPort: number
  }
  hasBearerCredential: boolean
  lastHello?: RemoteHostHello
}
export interface RemoteSessionBinding {
  targetId: Identifier
  runtimeKind: RemoteRuntimeKind
  adapterMode: RemoteAdapterMode
  projectId: Identifier
  hostSessionId: Identifier
}
export interface RemoteSnapshotResponse {
  snapshot: RemoteSessionSnapshot
  tailCursor: string
}
export interface RemoteSessionSnapshot {
  schemaVersion: 1
  minReaderVersion: string
  sessionId: Identifier
  runtimeKind: RemoteRuntimeKind
  projectId: Identifier
  items: RemoteSnapshotItem[]
  pendingInteractions: RemoteInteractionRequest[]
  turns: RemoteTurnStatus[]
  updatedAt: Timestamp
}
export interface RemoteInteractionRequest {
  interactionId: Identifier
  sessionId: Identifier
  turnId: Identifier
  workerGeneration: number
  kind: 'approval' | 'question' | 'permission'
  prompt: string
  /**
   * @maxItems 100
   */
  options: RemoteInteractionOption[]
  requestedAt: Timestamp
}
export interface RemoteInteractionOption {
  id: Identifier
  label: string
  description?: string
}
export interface RemoteTurnStatus {
  clientTurnId: Identifier
  turnId: Identifier
  state: 'prepared' | 'accepted' | 'dispatching' | 'started' | 'completed' | 'failed' | 'interrupted' | 'unknown'
  requestDigest: Sha256
  updatedAt: Timestamp
  error?: RemoteHostError
}
export interface RemoteHostError {
  code: string
  message: string
  retryable: boolean
  details?: {
    [k: string]: any
  }
}
export interface SessionEventBase {
  protocolVersion: 1
  scope: 'session'
  sessionId: Identifier
  turnId?: Identifier
  cursor: string
  eventId: Identifier
  occurredAt: Timestamp
}
export interface RemoteInteractionResponse {
  interactionId: Identifier
  workerGeneration: number
  status: 'allowed' | 'denied' | 'answered' | 'stale' | 'timed_out'
  optionId?: Identifier
  answer?: string
  respondedAt: Timestamp
}
export interface ProjectChangedEvent {
  protocolVersion: 1
  scope: 'project'
  projectId: Identifier
  cursor: string
  eventId: Identifier
  occurredAt: Timestamp
  type: 'project.changed'
  payload: {
    /**
     * @maxItems 10000
     */
    paths: string[]
    overflow: boolean
  }
}
export interface RemoteTurnRequest {
  clientTurnId: Identifier
  requestDigest: Sha256
  text: string
  /**
   * @maxItems 100
   */
  attachments: RemoteTurnAttachment[]
}
export interface RemoteTurnAttachment {
  blobId: Identifier
  kind: 'image' | 'file'
  name: string
  mimeType: string
  size: number
  sha256: Sha256
}
