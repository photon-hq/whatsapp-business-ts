import { describe, expect, it } from "bun:test";
import { WhatsAppError } from "../../src/errors/whatsapp-error.ts";
import { MessageStatus } from "../../src/generated/photon/whatsapp/v1/message_service.ts";
import {
  mapEvent,
  mapInboundMessage,
  mapMissedEvent,
  mapSendParams,
} from "../../src/transport/mapper.ts";
import type { SendMessageParams } from "../../src/types/messages.ts";

// A business-scoped user ID, in the format of Meta's example.
const USER_ID = "US.13491208655302741918";

describe("mapSendParams", () => {
  it("maps text string shorthand", () => {
    const params: SendMessageParams = { to: "+1234", text: "Hello" };
    const result = mapSendParams(params);
    expect(result.to).toBe("+1234");
    expect(result.text).toEqual({ body: "Hello" });
  });

  it("maps text object with previewUrl", () => {
    const params: SendMessageParams = {
      to: "+1234",
      text: { body: "https://example.com", previewUrl: true },
    };
    const result = mapSendParams(params);
    expect(result.text).toEqual({
      body: "https://example.com",
      previewUrl: true,
    });
  });

  it("maps image with link", () => {
    const params: SendMessageParams = {
      to: "+1234",
      image: { link: "https://img.com/photo.jpg", caption: "Photo" },
    };
    const result = mapSendParams(params);
    expect(result.image?.link).toBe("https://img.com/photo.jpg");
    expect(result.image?.caption).toBe("Photo");
  });

  it("maps video", () => {
    const result = mapSendParams({ to: "+1", video: { id: "vid123" } });
    expect(result.video?.id).toBe("vid123");
  });

  it("maps audio", () => {
    const result = mapSendParams({
      to: "+1",
      audio: { link: "https://a.mp3" },
    });
    expect(result.audio?.link).toBe("https://a.mp3");
  });

  it("maps document", () => {
    const result = mapSendParams({
      to: "+1",
      document: { id: "doc1", filename: "invoice.pdf" },
    });
    expect(result.document?.id).toBe("doc1");
    expect(result.document?.filename).toBe("invoice.pdf");
  });

  it("maps sticker", () => {
    const result = mapSendParams({ to: "+1", sticker: { id: "stk1" } });
    expect(result.sticker?.id).toBe("stk1");
  });

  it("maps location", () => {
    const result = mapSendParams({
      to: "+1",
      location: { latitude: 37.7749, longitude: -122.4194, name: "SF" },
    });
    expect(result.location?.latitude).toBe(37.7749);
    expect(result.location?.name).toBe("SF");
  });

  it("maps reaction", () => {
    const result = mapSendParams({
      to: "+1",
      reaction: { messageId: "msg1", emoji: "👍" },
    });
    expect(result.reaction?.messageId).toBe("msg1");
    expect(result.reaction?.emoji).toBe("👍");
  });

  it("maps contacts", () => {
    const result = mapSendParams({
      to: "+1",
      contacts: [
        {
          name: { formattedName: "John Doe" },
          phones: [{ phone: "+1234" }],
          emails: [],
          addresses: [],
          urls: [],
        },
      ],
    });
    expect(result.contacts.length).toBe(1);
    expect(result.contacts[0]?.name?.formattedName).toBe("John Doe");
  });

  it("maps replyTo and bizOpaqueCallbackData", () => {
    const result = mapSendParams({
      to: "+1",
      text: "Hi",
      replyTo: "wamid.xxx",
      bizOpaqueCallbackData: "cb123",
    });
    expect(result.replyToMessageId).toBe("wamid.xxx");
    expect(result.bizOpaqueCallbackData).toBe("cb123");
  });

  it("maps recipient for a user known only by business-scoped user ID", () => {
    const result = mapSendParams({ recipient: USER_ID, text: "Hi" });
    expect(result.recipient).toBe(USER_ID);
    expect(result.to).toBe("");
  });

  it("maps both to and recipient when both are set", () => {
    const result = mapSendParams({ to: "+1", recipient: USER_ID, text: "Hi" });
    expect(result.to).toBe("+1");
    expect(result.recipient).toBe(USER_ID);
  });

  it("maps template", () => {
    const result = mapSendParams({
      to: "+1",
      template: {
        name: "order_update",
        languageCode: "en_US",
        components: [
          { type: "body", parameters: [{ type: "text", text: "John" }] },
        ],
      },
    });
    expect(result.template?.name).toBe("order_update");
    expect(result.template?.components.length).toBe(1);
  });

  it("maps interactive", () => {
    const result = mapSendParams({
      to: "+1",
      interactive: {
        type: "button",
        body: "Choose",
        action: {
          buttons: [{ type: "reply", reply: { id: "a", title: "A" } }],
        },
      },
    });
    expect(result.interactive?.type).toBe("button");
  });

  it("maps cta_url parameters to ctaUrlParameters", () => {
    const result = mapSendParams({
      to: "+1",
      interactive: {
        type: "cta_url",
        body: "Connect your account to continue.",
        action: {
          name: "cta_url",
          parameters: { displayText: "Connect account", url: "https://x.co" },
        },
      },
    });
    expect(result.interactive?.action?.name).toBe("cta_url");
    expect(result.interactive?.action?.ctaUrlParameters).toEqual({
      displayText: "Connect account",
      url: "https://x.co",
    });
    expect(result.interactive?.action?.parameters).toBeUndefined();
  });

  it("keeps flow parameters in parameters", () => {
    const result = mapSendParams({
      to: "+1",
      interactive: {
        type: "flow",
        body: "Complete the form",
        action: {
          name: "flow",
          parameters: {
            flowMessageVersion: "3",
            flowToken: "token123",
            flowId: "flow123",
            flowCta: "Open Form",
          },
        },
      },
    });
    expect(result.interactive?.action?.parameters?.flowId).toBe("flow123");
    expect(result.interactive?.action?.ctaUrlParameters).toBeUndefined();
  });

  it("keeps flow parameters when a flow action also has displayText", () => {
    const result = mapSendParams({
      to: "+1",
      interactive: {
        type: "flow",
        body: "Complete the form",
        action: {
          name: "flow",
          parameters: {
            flowMessageVersion: "3",
            flowToken: "token123",
            flowId: "flow123",
            flowCta: "Open Form",
            displayText: "Open",
          },
        },
      },
    });
    expect(result.interactive?.action?.parameters?.flowId).toBe("flow123");
    expect(result.interactive?.action?.ctaUrlParameters).toBeUndefined();
  });

  it("keeps flow parameters under any name other than cta_url, as 0.3.2 did", () => {
    const result = mapSendParams({
      to: "+1",
      interactive: {
        type: "flow",
        body: "Complete the form",
        action: {
          name: "custom",
          parameters: {
            flowMessageVersion: "3",
            flowToken: "token123",
            flowId: "flow123",
            flowCta: "Open Form",
          },
        },
      },
    });
    expect(result.interactive?.action?.parameters?.flowId).toBe("flow123");
    expect(result.interactive?.action?.ctaUrlParameters).toBeUndefined();
  });

  it("sends no parameters when a cta_url action carries flow parameters", () => {
    const result = mapSendParams({
      to: "+1",
      interactive: {
        type: "cta_url",
        body: "Connect your account to continue.",
        action: {
          name: "cta_url",
          parameters: {
            flowMessageVersion: "3",
            flowToken: "token123",
            flowId: "flow123",
            flowCta: "Open Form",
          },
        },
      },
    });
    expect(result.interactive?.action?.parameters).toBeUndefined();
    expect(result.interactive?.action?.ctaUrlParameters).toBeUndefined();
  });

  it("sends no parameters when a cta_url action has flow parameters plus url", () => {
    const parameters = {
      flowMessageVersion: "3",
      flowToken: "token123",
      flowId: "flow123",
      flowCta: "Open Form",
      url: "https://x.co",
    };
    const result = mapSendParams({
      to: "+1",
      interactive: {
        type: "cta_url",
        body: "Connect your account to continue.",
        action: { name: "cta_url", parameters },
      },
    });
    expect(result.interactive?.action?.parameters).toBeUndefined();
    expect(result.interactive?.action?.ctaUrlParameters).toBeUndefined();
  });
});

describe("mapInboundMessage", () => {
  it("maps text message", () => {
    const result = mapInboundMessage({
      id: "msg1",
      from: "+1234",
      timestamp: new Date("2024-01-01"),
      type: "text",
      text: { body: "Hello" },
      contacts: [],
      errors: [],
    } as any);
    expect(result.content.type).toBe("text");
    if (result.content.type === "text") {
      expect(result.content.body).toBe("Hello");
    }
  });

  it("maps image message", () => {
    const result = mapInboundMessage({
      id: "msg2",
      from: "+1234",
      timestamp: new Date(),
      type: "image",
      image: { id: "img1", mimeType: "image/jpeg" },
      contacts: [],
      errors: [],
    } as any);
    expect(result.content.type).toBe("image");
    if (result.content.type === "image") {
      expect(result.content.media.id).toBe("img1");
    }
  });

  it("maps unknown type", () => {
    const result = mapInboundMessage({
      id: "msg3",
      from: "+1234",
      timestamp: new Date(),
      type: "some_future_type",
      contacts: [],
      errors: [],
    } as any);
    expect(result.content.type).toBe("unknown");
  });

  it("maps the sender's business-scoped user ID when the phone number is left out", () => {
    const result = mapInboundMessage({
      id: "msg4",
      from: "",
      fromUserId: USER_ID,
      timestamp: new Date(),
      type: "text",
      text: { body: "Hello" },
      contacts: [],
      errors: [],
    } as any);
    expect(result.from).toBe("");
    expect(result.fromUserId).toBe(USER_ID);
  });

  it("maps both the phone number and the business-scoped user ID when Meta sends both", () => {
    const result = mapInboundMessage({
      id: "msg5",
      from: "+1234",
      fromUserId: USER_ID,
      timestamp: new Date(),
      type: "text",
      text: { body: "Hello" },
      contacts: [],
      errors: [],
    } as any);
    expect(result.from).toBe("+1234");
    expect(result.fromUserId).toBe(USER_ID);
  });
});

describe("mapEvent", () => {
  it("maps message event", () => {
    const result = mapEvent({
      cursor: { value: "cursor1" },
      message: {
        id: "msg1",
        from: "+1234",
        timestamp: new Date(),
        type: "text",
        text: { body: "Hi" },
        contacts: [],
        errors: [],
      },
    } as any);
    expect(result?.type).toBe("message");
    expect(result?.cursor).toBe("cursor1");
  });

  it("maps status event", () => {
    const result = mapEvent({
      cursor: { value: "cursor2" },
      status: {
        id: "msg1",
        status: MessageStatus.MESSAGE_STATUS_DELIVERED,
        timestamp: new Date(),
        recipientId: "+1234",
        errors: [],
      },
    } as any);
    expect(result?.type).toBe("status");
    if (result?.type === "status") {
      expect(result.status.status).toBe("delivered");
    }
  });

  it("maps the recipient's business-scoped user ID on a status", () => {
    const result = mapEvent({
      cursor: { value: "cursor4" },
      status: {
        id: "msg1",
        status: MessageStatus.MESSAGE_STATUS_DELIVERED,
        timestamp: new Date(),
        recipientId: "",
        recipientUserId: USER_ID,
        errors: [],
      },
    } as any);
    expect(result?.type).toBe("status");
    if (result?.type === "status") {
      expect(result.status.recipientUserId).toBe(USER_ID);
    }
  });

  it("returns null for heartbeat", () => {
    const result = mapEvent({
      cursor: { value: "cursor3" },
      heartbeat: {},
    } as any);
    expect(result).toBeNull();
  });
});

describe("mapMissedEvent", () => {
  it("maps missed message event", () => {
    const result = mapMissedEvent({
      cursor: { value: "c1" },
      message: {
        id: "msg1",
        from: "+1",
        timestamp: new Date(),
        type: "text",
        text: { body: "Missed" },
        contacts: [],
        errors: [],
      },
    } as any);
    expect(result?.type).toBe("message");
  });

  it("returns null for empty payload", () => {
    const result = mapMissedEvent({ cursor: { value: "c2" } } as any);
    expect(result).toBeNull();
  });
});

describe("missing required timestamp", () => {
  const message = {
    id: "msg-ts",
    from: "+1",
    type: "text",
    text: { body: "hi" },
    contacts: [],
    errors: [],
  };
  const status = {
    id: "st-ts",
    status: MessageStatus.MESSAGE_STATUS_DELIVERED,
    recipientId: "+1",
    errors: [],
  };

  it("mapInboundMessage throws instead of returning Date(0)", () => {
    expect(() => mapInboundMessage(message as any)).toThrow(
      "required timestamp (id: msg-ts)"
    );
    expect(() => mapInboundMessage(message as any)).toThrow(WhatsAppError);
  });

  it("mapEvent throws for a status update without timestamp", () => {
    expect(() => mapEvent({ cursor: { value: "c" }, status } as any)).toThrow(
      "status update without the required timestamp (id: st-ts)"
    );
  });

  it("mapMissedEvent throws for message and status without timestamp", () => {
    expect(() =>
      mapMissedEvent({ cursor: { value: "c" }, message } as any)
    ).toThrow(WhatsAppError);
    expect(() =>
      mapMissedEvent({ cursor: { value: "c" }, status } as any)
    ).toThrow(WhatsAppError);
  });

  it("still maps valid timestamps", () => {
    const ts = new Date("2024-05-06T07:08:09Z");
    expect(
      mapInboundMessage({ ...message, timestamp: ts } as any).timestamp
    ).toBe(ts);
    const ev = mapEvent({
      cursor: { value: "c" },
      status: { ...status, timestamp: ts },
    } as any);
    expect(ev?.type === "status" && ev.status.timestamp).toBe(ts);
  });
});
