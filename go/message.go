package bot567

import (
	"bytes"
	"errors"

	pb "github.com/Chinachani/567bot-protocol/bot567/v2"
	"google.golang.org/protobuf/proto"
)

func Message(blocks ...*pb.Block) *pb.Message { return &pb.Message{Blocks: blocks} }

// QuoteSource requests a quote of the invoking command, if the transport can
// resolve it. The plugin never supplies a message identifier.
func QuoteSource(blocks ...*pb.Block) *pb.Message {
	return &pb.Message{Blocks: blocks, QuoteSource: true}
}

// WithPrivateState attaches a conditional replacement without changing a shared reply.
func WithPrivateState(event *pb.Event, reply *pb.Message, data []byte) (*pb.Message, error) {
	if event.GetPrivateState() == nil || reply == nil || reply.PrivateUpdate != nil || len(data) > 4096 {
		return nil, errors.New("private update unavailable or invalid")
	}
	out := proto.CloneOf(reply)
	out.PrivateUpdate = &pb.PrivateState{Revision: event.PrivateState.Revision, Data: bytes.Clone(data)}
	return out, nil
}

// ReplyImage uses only the current event's image. Check GetImageHandle()
// first and return an explanatory text if the capability is unavailable.
func ReplyImage(event *pb.Event) *pb.Message {
	return Message(&pb.Block{Content: &pb.Block_ReplyImage{ReplyImage: event.GetImageHandle()}})
}
func Heading(s string) *pb.Block             { return &pb.Block{Content: &pb.Block_Heading{Heading: s}} }
func Paragraph(s string) *pb.Block           { return &pb.Block{Content: &pb.Block_Paragraph{Paragraph: s}} }
func Text(s string) *pb.Cell                 { return &pb.Cell{Text: s} }
func Prefill(label, command string) *pb.Cell { return &pb.Cell{Text: label, Prefill: command} }

func Field(label, value string) *pb.Field { return &pb.Field{Label: label, Value: value} }

func Card(title, body string, collapsed bool, fields ...*pb.Field) *pb.Block {
	return &pb.Block{Content: &pb.Block_Card{Card: &pb.Card{
		Title: title, Body: body, Collapsed: collapsed, Fields: fields,
	}}}
}

func ItemList(ordered bool, items ...*pb.Cell) *pb.Block {
	return &pb.Block{Content: &pb.Block_ItemList{ItemList: &pb.ItemList{Ordered: ordered, Items: items}}}
}

func Row(cells ...*pb.Cell) *pb.Row { return &pb.Row{Cells: cells} }
func Table(columns []string, rows ...*pb.Row) *pb.Block {
	return &pb.Block{Content: &pb.Block_Table{Table: &pb.Table{Columns: columns, Rows: rows}}}
}
func Button(label, handler string) *pb.Button { return &pb.Button{Label: label, Handler: handler} }
func Buttons(items ...*pb.Button) *pb.Block {
	return &pb.Block{Content: &pb.Block_Buttons{Buttons: &pb.Buttons{Items: items}}}
}
