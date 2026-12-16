from google.protobuf.internal import containers as _containers
from google.protobuf.internal import enum_type_wrapper as _enum_type_wrapper
from google.protobuf import descriptor as _descriptor
from google.protobuf import message as _message
from collections.abc import Iterable as _Iterable, Mapping as _Mapping
from typing import ClassVar as _ClassVar, Optional as _Optional, Union as _Union

DESCRIPTOR: _descriptor.FileDescriptor

class Scene(int, metaclass=_enum_type_wrapper.EnumTypeWrapper):
    __slots__ = ()
    SCENE_UNSPECIFIED: _ClassVar[Scene]
    PRIVATE: _ClassVar[Scene]
    GROUP: _ClassVar[Scene]

class LinkState(int, metaclass=_enum_type_wrapper.EnumTypeWrapper):
    __slots__ = ()
    LINK_UNSPECIFIED: _ClassVar[LinkState]
    LINK_OFFLINE: _ClassVar[LinkState]
    LINK_ONLINE: _ClassVar[LinkState]
SCENE_UNSPECIFIED: Scene
PRIVATE: Scene
GROUP: Scene
LINK_UNSPECIFIED: LinkState
LINK_OFFLINE: LinkState
LINK_ONLINE: LinkState

class Hello(_message.Message):
    __slots__ = ("api_version", "features")
    API_VERSION_FIELD_NUMBER: _ClassVar[int]
    FEATURES_FIELD_NUMBER: _ClassVar[int]
    api_version: int
    features: _containers.RepeatedScalarFieldContainer[str]
    def __init__(self, api_version: _Optional[int] = ..., features: _Optional[_Iterable[str]] = ...) -> None: ...

class Manifest(_message.Message):
    __slots__ = ("api_version", "plugin_id", "commands", "handlers", "required_features")
    API_VERSION_FIELD_NUMBER: _ClassVar[int]
    PLUGIN_ID_FIELD_NUMBER: _ClassVar[int]
    COMMANDS_FIELD_NUMBER: _ClassVar[int]
    HANDLERS_FIELD_NUMBER: _ClassVar[int]
    REQUIRED_FEATURES_FIELD_NUMBER: _ClassVar[int]
    api_version: int
    plugin_id: str
    commands: _containers.RepeatedScalarFieldContainer[str]
    handlers: _containers.RepeatedScalarFieldContainer[str]
    required_features: _containers.RepeatedScalarFieldContainer[str]
    def __init__(self, api_version: _Optional[int] = ..., plugin_id: _Optional[str] = ..., commands: _Optional[_Iterable[str]] = ..., handlers: _Optional[_Iterable[str]] = ..., required_features: _Optional[_Iterable[str]] = ...) -> None: ...

class Account(_message.Message):
    __slots__ = ("platform", "bot_id")
    PLATFORM_FIELD_NUMBER: _ClassVar[int]
    BOT_ID_FIELD_NUMBER: _ClassVar[int]
    platform: str
    bot_id: str
    def __init__(self, platform: _Optional[str] = ..., bot_id: _Optional[str] = ...) -> None: ...

class Conversation(_message.Message):
    __slots__ = ("scene", "id", "topic_id")
    SCENE_FIELD_NUMBER: _ClassVar[int]
    ID_FIELD_NUMBER: _ClassVar[int]
    TOPIC_ID_FIELD_NUMBER: _ClassVar[int]
    scene: Scene
    id: str
    topic_id: str
    def __init__(self, scene: _Optional[_Union[Scene, str]] = ..., id: _Optional[str] = ..., topic_id: _Optional[str] = ...) -> None: ...

class Event(_message.Message):
    __slots__ = ("account", "conversation", "event_id", "sender_id", "text", "handler", "preferred_language", "image_handle", "media_limits", "private_state", "message_context", "image_input", "photo_actions")
    ACCOUNT_FIELD_NUMBER: _ClassVar[int]
    CONVERSATION_FIELD_NUMBER: _ClassVar[int]
    EVENT_ID_FIELD_NUMBER: _ClassVar[int]
    SENDER_ID_FIELD_NUMBER: _ClassVar[int]
    TEXT_FIELD_NUMBER: _ClassVar[int]
    HANDLER_FIELD_NUMBER: _ClassVar[int]
    PREFERRED_LANGUAGE_FIELD_NUMBER: _ClassVar[int]
    IMAGE_HANDLE_FIELD_NUMBER: _ClassVar[int]
    MEDIA_LIMITS_FIELD_NUMBER: _ClassVar[int]
    PRIVATE_STATE_FIELD_NUMBER: _ClassVar[int]
    MESSAGE_CONTEXT_FIELD_NUMBER: _ClassVar[int]
    IMAGE_INPUT_FIELD_NUMBER: _ClassVar[int]
    PHOTO_ACTIONS_FIELD_NUMBER: _ClassVar[int]
    account: Account
    conversation: Conversation
    event_id: str
    sender_id: str
    text: str
    handler: str
    preferred_language: str
    image_handle: str
    media_limits: _containers.RepeatedCompositeFieldContainer[MediaLimit]
    private_state: PrivateState
    message_context: MessageContext
    image_input: ImageInput
    photo_actions: bool
    def __init__(self, account: _Optional[_Union[Account, _Mapping]] = ..., conversation: _Optional[_Union[Conversation, _Mapping]] = ..., event_id: _Optional[str] = ..., sender_id: _Optional[str] = ..., text: _Optional[str] = ..., handler: _Optional[str] = ..., preferred_language: _Optional[str] = ..., image_handle: _Optional[str] = ..., media_limits: _Optional[_Iterable[_Union[MediaLimit, _Mapping]]] = ..., private_state: _Optional[_Union[PrivateState, _Mapping]] = ..., message_context: _Optional[_Union[MessageContext, _Mapping]] = ..., image_input: _Optional[_Union[ImageInput, _Mapping]] = ..., photo_actions: _Optional[bool] = ...) -> None: ...

class ImageInput(_message.Message):
    __slots__ = ("jpeg", "unavailable")
    JPEG_FIELD_NUMBER: _ClassVar[int]
    UNAVAILABLE_FIELD_NUMBER: _ClassVar[int]
    jpeg: bytes
    unavailable: bool
    def __init__(self, jpeg: _Optional[bytes] = ..., unavailable: _Optional[bool] = ...) -> None: ...

class MessageContext(_message.Message):
    __slots__ = ("sender_name", "member_nickname", "member_role", "has_avatar", "kind", "card_type", "mentions", "attachments")
    SENDER_NAME_FIELD_NUMBER: _ClassVar[int]
    MEMBER_NICKNAME_FIELD_NUMBER: _ClassVar[int]
    MEMBER_ROLE_FIELD_NUMBER: _ClassVar[int]
    HAS_AVATAR_FIELD_NUMBER: _ClassVar[int]
    KIND_FIELD_NUMBER: _ClassVar[int]
    CARD_TYPE_FIELD_NUMBER: _ClassVar[int]
    MENTIONS_FIELD_NUMBER: _ClassVar[int]
    ATTACHMENTS_FIELD_NUMBER: _ClassVar[int]
    sender_name: str
    member_nickname: str
    member_role: str
    has_avatar: bool
    kind: str
    card_type: str
    mentions: _containers.RepeatedCompositeFieldContainer[Mention]
    attachments: _containers.RepeatedCompositeFieldContainer[AttachmentInfo]
    def __init__(self, sender_name: _Optional[str] = ..., member_nickname: _Optional[str] = ..., member_role: _Optional[str] = ..., has_avatar: _Optional[bool] = ..., kind: _Optional[str] = ..., card_type: _Optional[str] = ..., mentions: _Optional[_Iterable[_Union[Mention, _Mapping]]] = ..., attachments: _Optional[_Iterable[_Union[AttachmentInfo, _Mapping]]] = ...) -> None: ...

class Mention(_message.Message):
    __slots__ = ("member_id", "name", "member_nickname")
    MEMBER_ID_FIELD_NUMBER: _ClassVar[int]
    NAME_FIELD_NUMBER: _ClassVar[int]
    MEMBER_NICKNAME_FIELD_NUMBER: _ClassVar[int]
    member_id: str
    name: str
    member_nickname: str
    def __init__(self, member_id: _Optional[str] = ..., name: _Optional[str] = ..., member_nickname: _Optional[str] = ...) -> None: ...

class AttachmentInfo(_message.Message):
    __slots__ = ("content_type", "size", "width", "height")
    CONTENT_TYPE_FIELD_NUMBER: _ClassVar[int]
    SIZE_FIELD_NUMBER: _ClassVar[int]
    WIDTH_FIELD_NUMBER: _ClassVar[int]
    HEIGHT_FIELD_NUMBER: _ClassVar[int]
    content_type: str
    size: int
    width: int
    height: int
    def __init__(self, content_type: _Optional[str] = ..., size: _Optional[int] = ..., width: _Optional[int] = ..., height: _Optional[int] = ...) -> None: ...

class PrivateState(_message.Message):
    __slots__ = ("revision", "data")
    REVISION_FIELD_NUMBER: _ClassVar[int]
    DATA_FIELD_NUMBER: _ClassVar[int]
    revision: int
    data: bytes
    def __init__(self, revision: _Optional[int] = ..., data: _Optional[bytes] = ...) -> None: ...

class MediaLimit(_message.Message):
    __slots__ = ("mime", "max_bytes")
    MIME_FIELD_NUMBER: _ClassVar[int]
    MAX_BYTES_FIELD_NUMBER: _ClassVar[int]
    mime: str
    max_bytes: int
    def __init__(self, mime: _Optional[str] = ..., max_bytes: _Optional[int] = ...) -> None: ...

class MediaHeader(_message.Message):
    __slots__ = ("mime", "name", "size")
    MIME_FIELD_NUMBER: _ClassVar[int]
    NAME_FIELD_NUMBER: _ClassVar[int]
    SIZE_FIELD_NUMBER: _ClassVar[int]
    mime: str
    name: str
    size: int
    def __init__(self, mime: _Optional[str] = ..., name: _Optional[str] = ..., size: _Optional[int] = ...) -> None: ...

class PhotoActions(_message.Message):
    __slots__ = ("rows", "caption", "reply_action", "action_ttl_seconds")
    ROWS_FIELD_NUMBER: _ClassVar[int]
    CAPTION_FIELD_NUMBER: _ClassVar[int]
    REPLY_ACTION_FIELD_NUMBER: _ClassVar[int]
    ACTION_TTL_SECONDS_FIELD_NUMBER: _ClassVar[int]
    rows: _containers.RepeatedCompositeFieldContainer[Row]
    caption: str
    reply_action: int
    action_ttl_seconds: int
    def __init__(self, rows: _Optional[_Iterable[_Union[Row, _Mapping]]] = ..., caption: _Optional[str] = ..., reply_action: _Optional[int] = ..., action_ttl_seconds: _Optional[int] = ...) -> None: ...

class PhotoReply(_message.Message):
    __slots__ = ("media", "actions")
    MEDIA_FIELD_NUMBER: _ClassVar[int]
    ACTIONS_FIELD_NUMBER: _ClassVar[int]
    media: MediaHeader
    actions: PhotoActions
    def __init__(self, media: _Optional[_Union[MediaHeader, _Mapping]] = ..., actions: _Optional[_Union[PhotoActions, _Mapping]] = ...) -> None: ...

class ReplyFrame(_message.Message):
    __slots__ = ("message", "media", "chunk", "sha256", "route", "photo")
    MESSAGE_FIELD_NUMBER: _ClassVar[int]
    MEDIA_FIELD_NUMBER: _ClassVar[int]
    CHUNK_FIELD_NUMBER: _ClassVar[int]
    SHA256_FIELD_NUMBER: _ClassVar[int]
    ROUTE_FIELD_NUMBER: _ClassVar[int]
    PHOTO_FIELD_NUMBER: _ClassVar[int]
    message: Message
    media: MediaHeader
    chunk: bytes
    sha256: bytes
    route: Delivery
    photo: PhotoReply
    def __init__(self, message: _Optional[_Union[Message, _Mapping]] = ..., media: _Optional[_Union[MediaHeader, _Mapping]] = ..., chunk: _Optional[bytes] = ..., sha256: _Optional[bytes] = ..., route: _Optional[_Union[Delivery, _Mapping]] = ..., photo: _Optional[_Union[PhotoReply, _Mapping]] = ...) -> None: ...

class Message(_message.Message):
    __slots__ = ("blocks", "action_ttl_seconds", "private_update", "quote_source")
    BLOCKS_FIELD_NUMBER: _ClassVar[int]
    ACTION_TTL_SECONDS_FIELD_NUMBER: _ClassVar[int]
    PRIVATE_UPDATE_FIELD_NUMBER: _ClassVar[int]
    QUOTE_SOURCE_FIELD_NUMBER: _ClassVar[int]
    blocks: _containers.RepeatedCompositeFieldContainer[Block]
    action_ttl_seconds: int
    private_update: PrivateState
    quote_source: bool
    def __init__(self, blocks: _Optional[_Iterable[_Union[Block, _Mapping]]] = ..., action_ttl_seconds: _Optional[int] = ..., private_update: _Optional[_Union[PrivateState, _Mapping]] = ..., quote_source: _Optional[bool] = ...) -> None: ...

class Block(_message.Message):
    __slots__ = ("heading", "paragraph", "table", "buttons", "card", "item_list", "reply_image")
    HEADING_FIELD_NUMBER: _ClassVar[int]
    PARAGRAPH_FIELD_NUMBER: _ClassVar[int]
    TABLE_FIELD_NUMBER: _ClassVar[int]
    BUTTONS_FIELD_NUMBER: _ClassVar[int]
    CARD_FIELD_NUMBER: _ClassVar[int]
    ITEM_LIST_FIELD_NUMBER: _ClassVar[int]
    REPLY_IMAGE_FIELD_NUMBER: _ClassVar[int]
    heading: str
    paragraph: str
    table: Table
    buttons: Buttons
    card: Card
    item_list: ItemList
    reply_image: str
    def __init__(self, heading: _Optional[str] = ..., paragraph: _Optional[str] = ..., table: _Optional[_Union[Table, _Mapping]] = ..., buttons: _Optional[_Union[Buttons, _Mapping]] = ..., card: _Optional[_Union[Card, _Mapping]] = ..., item_list: _Optional[_Union[ItemList, _Mapping]] = ..., reply_image: _Optional[str] = ...) -> None: ...

class Card(_message.Message):
    __slots__ = ("title", "body", "fields", "collapsed", "resource_key")
    TITLE_FIELD_NUMBER: _ClassVar[int]
    BODY_FIELD_NUMBER: _ClassVar[int]
    FIELDS_FIELD_NUMBER: _ClassVar[int]
    COLLAPSED_FIELD_NUMBER: _ClassVar[int]
    RESOURCE_KEY_FIELD_NUMBER: _ClassVar[int]
    title: str
    body: str
    fields: _containers.RepeatedCompositeFieldContainer[Field]
    collapsed: bool
    resource_key: str
    def __init__(self, title: _Optional[str] = ..., body: _Optional[str] = ..., fields: _Optional[_Iterable[_Union[Field, _Mapping]]] = ..., collapsed: _Optional[bool] = ..., resource_key: _Optional[str] = ...) -> None: ...

class Field(_message.Message):
    __slots__ = ("label", "value")
    LABEL_FIELD_NUMBER: _ClassVar[int]
    VALUE_FIELD_NUMBER: _ClassVar[int]
    label: str
    value: str
    def __init__(self, label: _Optional[str] = ..., value: _Optional[str] = ...) -> None: ...

class ItemList(_message.Message):
    __slots__ = ("items", "ordered")
    ITEMS_FIELD_NUMBER: _ClassVar[int]
    ORDERED_FIELD_NUMBER: _ClassVar[int]
    items: _containers.RepeatedCompositeFieldContainer[Cell]
    ordered: bool
    def __init__(self, items: _Optional[_Iterable[_Union[Cell, _Mapping]]] = ..., ordered: _Optional[bool] = ...) -> None: ...

class Table(_message.Message):
    __slots__ = ("columns", "rows")
    COLUMNS_FIELD_NUMBER: _ClassVar[int]
    ROWS_FIELD_NUMBER: _ClassVar[int]
    columns: _containers.RepeatedScalarFieldContainer[str]
    rows: _containers.RepeatedCompositeFieldContainer[Row]
    def __init__(self, columns: _Optional[_Iterable[str]] = ..., rows: _Optional[_Iterable[_Union[Row, _Mapping]]] = ...) -> None: ...

class Row(_message.Message):
    __slots__ = ("cells",)
    CELLS_FIELD_NUMBER: _ClassVar[int]
    cells: _containers.RepeatedCompositeFieldContainer[Cell]
    def __init__(self, cells: _Optional[_Iterable[_Union[Cell, _Mapping]]] = ...) -> None: ...

class Cell(_message.Message):
    __slots__ = ("text", "prefill", "action")
    TEXT_FIELD_NUMBER: _ClassVar[int]
    PREFILL_FIELD_NUMBER: _ClassVar[int]
    ACTION_FIELD_NUMBER: _ClassVar[int]
    text: str
    prefill: str
    action: CellAction
    def __init__(self, text: _Optional[str] = ..., prefill: _Optional[str] = ..., action: _Optional[_Union[CellAction, _Mapping]] = ...) -> None: ...

class CellAction(_message.Message):
    __slots__ = ("command", "prompt", "separate_reply")
    COMMAND_FIELD_NUMBER: _ClassVar[int]
    PROMPT_FIELD_NUMBER: _ClassVar[int]
    SEPARATE_REPLY_FIELD_NUMBER: _ClassVar[int]
    command: str
    prompt: str
    separate_reply: bool
    def __init__(self, command: _Optional[str] = ..., prompt: _Optional[str] = ..., separate_reply: _Optional[bool] = ...) -> None: ...

class Buttons(_message.Message):
    __slots__ = ("items",)
    ITEMS_FIELD_NUMBER: _ClassVar[int]
    items: _containers.RepeatedCompositeFieldContainer[Button]
    def __init__(self, items: _Optional[_Iterable[_Union[Button, _Mapping]]] = ...) -> None: ...

class Button(_message.Message):
    __slots__ = ("label", "handler", "choice_group", "style", "visited_label", "confirm_prompt", "confirm_text", "cancel_text")
    class Style(int, metaclass=_enum_type_wrapper.EnumTypeWrapper):
        __slots__ = ()
        DEFAULT: _ClassVar[Button.Style]
        SECONDARY: _ClassVar[Button.Style]
        DANGER: _ClassVar[Button.Style]
        PRIMARY: _ClassVar[Button.Style]
    DEFAULT: Button.Style
    SECONDARY: Button.Style
    DANGER: Button.Style
    PRIMARY: Button.Style
    LABEL_FIELD_NUMBER: _ClassVar[int]
    HANDLER_FIELD_NUMBER: _ClassVar[int]
    CHOICE_GROUP_FIELD_NUMBER: _ClassVar[int]
    STYLE_FIELD_NUMBER: _ClassVar[int]
    VISITED_LABEL_FIELD_NUMBER: _ClassVar[int]
    CONFIRM_PROMPT_FIELD_NUMBER: _ClassVar[int]
    CONFIRM_TEXT_FIELD_NUMBER: _ClassVar[int]
    CANCEL_TEXT_FIELD_NUMBER: _ClassVar[int]
    label: str
    handler: str
    choice_group: int
    style: Button.Style
    visited_label: str
    confirm_prompt: str
    confirm_text: str
    cancel_text: str
    def __init__(self, label: _Optional[str] = ..., handler: _Optional[str] = ..., choice_group: _Optional[int] = ..., style: _Optional[_Union[Button.Style, str]] = ..., visited_label: _Optional[str] = ..., confirm_prompt: _Optional[str] = ..., confirm_text: _Optional[str] = ..., cancel_text: _Optional[str] = ...) -> None: ...

class ImageRequest(_message.Message):
    __slots__ = ("account", "conversation", "connection_id", "event_id", "sender_id", "image_ref")
    ACCOUNT_FIELD_NUMBER: _ClassVar[int]
    CONVERSATION_FIELD_NUMBER: _ClassVar[int]
    CONNECTION_ID_FIELD_NUMBER: _ClassVar[int]
    EVENT_ID_FIELD_NUMBER: _ClassVar[int]
    SENDER_ID_FIELD_NUMBER: _ClassVar[int]
    IMAGE_REF_FIELD_NUMBER: _ClassVar[int]
    account: Account
    conversation: Conversation
    connection_id: str
    event_id: str
    sender_id: str
    image_ref: str
    def __init__(self, account: _Optional[_Union[Account, _Mapping]] = ..., conversation: _Optional[_Union[Conversation, _Mapping]] = ..., connection_id: _Optional[str] = ..., event_id: _Optional[str] = ..., sender_id: _Optional[str] = ..., image_ref: _Optional[str] = ...) -> None: ...

class Incoming(_message.Message):
    __slots__ = ("conversation", "event_id", "sender_id", "reply_to", "text", "callback_token", "link", "connection_id", "image_ref", "media_stream", "message_context", "source_reference", "image_read")
    CONVERSATION_FIELD_NUMBER: _ClassVar[int]
    EVENT_ID_FIELD_NUMBER: _ClassVar[int]
    SENDER_ID_FIELD_NUMBER: _ClassVar[int]
    REPLY_TO_FIELD_NUMBER: _ClassVar[int]
    TEXT_FIELD_NUMBER: _ClassVar[int]
    CALLBACK_TOKEN_FIELD_NUMBER: _ClassVar[int]
    LINK_FIELD_NUMBER: _ClassVar[int]
    CONNECTION_ID_FIELD_NUMBER: _ClassVar[int]
    IMAGE_REF_FIELD_NUMBER: _ClassVar[int]
    MEDIA_STREAM_FIELD_NUMBER: _ClassVar[int]
    MESSAGE_CONTEXT_FIELD_NUMBER: _ClassVar[int]
    SOURCE_REFERENCE_FIELD_NUMBER: _ClassVar[int]
    IMAGE_READ_FIELD_NUMBER: _ClassVar[int]
    conversation: Conversation
    event_id: str
    sender_id: str
    reply_to: str
    text: str
    callback_token: str
    link: LinkState
    connection_id: str
    image_ref: str
    media_stream: bool
    message_context: MessageContext
    source_reference: str
    image_read: bool
    def __init__(self, conversation: _Optional[_Union[Conversation, _Mapping]] = ..., event_id: _Optional[str] = ..., sender_id: _Optional[str] = ..., reply_to: _Optional[str] = ..., text: _Optional[str] = ..., callback_token: _Optional[str] = ..., link: _Optional[_Union[LinkState, str]] = ..., connection_id: _Optional[str] = ..., image_ref: _Optional[str] = ..., media_stream: _Optional[bool] = ..., message_context: _Optional[_Union[MessageContext, _Mapping]] = ..., source_reference: _Optional[str] = ..., image_read: _Optional[bool] = ...) -> None: ...

class Delivery(_message.Message):
    __slots__ = ("account", "conversation", "delivery_id", "plain_text", "connection_id", "image_ref")
    ACCOUNT_FIELD_NUMBER: _ClassVar[int]
    CONVERSATION_FIELD_NUMBER: _ClassVar[int]
    DELIVERY_ID_FIELD_NUMBER: _ClassVar[int]
    PLAIN_TEXT_FIELD_NUMBER: _ClassVar[int]
    CONNECTION_ID_FIELD_NUMBER: _ClassVar[int]
    IMAGE_REF_FIELD_NUMBER: _ClassVar[int]
    account: Account
    conversation: Conversation
    delivery_id: str
    plain_text: str
    connection_id: str
    image_ref: str
    def __init__(self, account: _Optional[_Union[Account, _Mapping]] = ..., conversation: _Optional[_Union[Conversation, _Mapping]] = ..., delivery_id: _Optional[str] = ..., plain_text: _Optional[str] = ..., connection_id: _Optional[str] = ..., image_ref: _Optional[str] = ...) -> None: ...

class Receipt(_message.Message):
    __slots__ = ("status", "message_id", "reference_id", "upload")
    class Status(int, metaclass=_enum_type_wrapper.EnumTypeWrapper):
        __slots__ = ()
        UNKNOWN: _ClassVar[Receipt.Status]
        ACCEPTED: _ClassVar[Receipt.Status]
        REJECTED: _ClassVar[Receipt.Status]
        PARTIAL: _ClassVar[Receipt.Status]
    UNKNOWN: Receipt.Status
    ACCEPTED: Receipt.Status
    REJECTED: Receipt.Status
    PARTIAL: Receipt.Status
    class Upload(int, metaclass=_enum_type_wrapper.EnumTypeWrapper):
        __slots__ = ()
        NO_UPLOAD: _ClassVar[Receipt.Upload]
        UPLOAD_UNKNOWN: _ClassVar[Receipt.Upload]
        UPLOAD_REJECTED: _ClassVar[Receipt.Upload]
        UPLOADED: _ClassVar[Receipt.Upload]
    NO_UPLOAD: Receipt.Upload
    UPLOAD_UNKNOWN: Receipt.Upload
    UPLOAD_REJECTED: Receipt.Upload
    UPLOADED: Receipt.Upload
    STATUS_FIELD_NUMBER: _ClassVar[int]
    MESSAGE_ID_FIELD_NUMBER: _ClassVar[int]
    REFERENCE_ID_FIELD_NUMBER: _ClassVar[int]
    UPLOAD_FIELD_NUMBER: _ClassVar[int]
    status: Receipt.Status
    message_id: str
    reference_id: str
    upload: Receipt.Upload
    def __init__(self, status: _Optional[_Union[Receipt.Status, str]] = ..., message_id: _Optional[str] = ..., reference_id: _Optional[str] = ..., upload: _Optional[_Union[Receipt.Upload, str]] = ...) -> None: ...
