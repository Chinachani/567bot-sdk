package bot567

import (
	"bytes"
	"context"
	"crypto/sha256"
	"strings"
	"testing"

	pb "github.com/Chinachani/567bot-protocol/bot567/v2"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/proto"
)

func TestPhotoActionLimits(t *testing.T) {
	view, err := Action("预览", "/menu preview", ActionOptions{SeparateReply: true})
	if err != nil {
		t.Fatal(err)
	}
	ask, err := Action("提问", "/menu ask", ActionOptions{Prompt: "请回复问题"})
	if err != nil {
		t.Fatal(err)
	}
	rows := make([]*pb.Row, 8)
	for i := range rows {
		rows[i] = Row(view, view, ask)
	}
	controls, err := PhotoActions(rows, PhotoActionOptions{
		Caption: strings.Repeat("😀", 128), ReplyAction: 24, ActionTTLSeconds: 300,
	})
	if err != nil || controls.ReplyAction != 24 || controls.ActionTtlSeconds != 300 {
		t.Fatalf("invalid boundary result: %v, %v", controls, err)
	}
	mixed := proto.CloneOf(view)
	mixed.Prefill = "/menu "
	conflict := proto.CloneOf(ask)
	conflict.Action.SeparateReply = true
	long := proto.CloneOf(view)
	long.Text = strings.Repeat("字", 33)
	for _, invalid := range [][]*pb.Row{
		nil, {nil}, {Row()}, {Row(nil)}, {Row(Text("文字"))}, {Row(Prefill("草稿", "/menu "))},
		{Row(mixed)}, {Row(conflict)}, {Row(long)}, {Row(view, view, view, view, view)},
		append(rows, Row(view)), append(rows[:7:7], Row(view, view, view, view)),
	} {
		if _, err := PhotoActions(invalid, PhotoActionOptions{}); err == nil {
			t.Errorf("accepted rows: %v", invalid)
		}
	}
	for _, opts := range []PhotoActionOptions{
		{Caption: "x\ny"}, {Caption: "x\u2028y"}, {Caption: "x\u202ey"}, {Caption: strings.Repeat("😀", 129)},
		{ReplyAction: 1}, {ReplyAction: 3}, {ActionTTLSeconds: 301},
	} {
		if _, err := PhotoActions([]*pb.Row{Row(view, ask)}, opts); err == nil {
			t.Errorf("accepted options: %+v", opts)
		}
	}
}

type photoSource struct {
	*bytes.Reader
	closed bool
}

func (s *photoSource) Close() error {
	s.closed = true
	return nil
}

func TestPhotoStream(t *testing.T) {
	data := bytes.Repeat([]byte("x"), 32769)
	digest := sha256.Sum256(data)
	size := uint32(len(data))
	ask, err := Action("提问", "/menu ask", ActionOptions{Prompt: "请回复问题"})
	if err != nil {
		t.Fatal(err)
	}
	actions, err := PhotoActions([]*pb.Row{Row(ask)}, PhotoActionOptions{ReplyAction: 1, Caption: "图片"})
	if err != nil {
		t.Fatal(err)
	}
	foreign := proto.CloneOf(actions)
	foreign.Rows[0].Cells[0].Action.Command = "/menu2 ask"
	invalid := proto.CloneOf(actions)
	invalid.ActionTtlSeconds = 301
	for _, tc := range []struct {
		name, mime string
		enabled    bool
		maxBytes   uint32
		actions    *pb.PhotoActions
		code       codes.Code
	}{
		{"a.png", "image/png", true, size, actions, codes.OK},
		{"a.jpg", "image/jpeg", true, size, actions, codes.OK},
		{"plain.png", "image/png", true, size, nil, codes.OK},
		{"plain.txt", "text/plain", false, size, nil, codes.OK},
		{"disabled.png", "image/png", false, size, actions, codes.PermissionDenied},
		{"text.txt", "text/plain", true, size, actions, codes.InvalidArgument},
		{"other.gif", "image/gif", true, size, actions, codes.InvalidArgument},
		{"large.png", "image/png", true, size - 1, actions, codes.InvalidArgument},
		{"foreign.png", "image/png", true, size, foreign, codes.InvalidArgument},
		{"invalid.png", "image/png", true, size, invalid, codes.InvalidArgument},
	} {
		t.Run(tc.name, func(t *testing.T) {
			source := &photoSource{Reader: bytes.NewReader(data)}
			p := Plugin{Commands: []string{"/menu"}, OnStream: func(context.Context, *pb.Event) (*pb.Message, *Media, error) {
				return nil, &Media{Name: tc.name, MIME: tc.mime, Size: size, Source: source, Actions: tc.actions}, nil
			}}
			event := &pb.Event{
				Content: &pb.Event_Text{Text: "/menu"}, PhotoActions: tc.enabled,
				MediaLimits: []*pb.MediaLimit{{Mime: tc.mime, MaxBytes: tc.maxBytes}},
			}
			stream := &captureStream[pb.ReplyFrame]{ctx: t.Context()}
			err := p.HandleStream(event, stream)
			if status.Code(err) != tc.code || !source.closed {
				t.Fatalf("error=%v closed=%t", err, source.closed)
			}
			if tc.code != codes.OK {
				if len(stream.frames) != 0 || source.Len() != len(data) {
					t.Fatal("rejected reply started streaming")
				}
				return
			}
			frames := stream.frames
			if len(frames) != 4 || !bytes.Equal(frames[1].GetChunk(), data[:32768]) ||
				!bytes.Equal(frames[2].GetChunk(), data[32768:]) || !bytes.Equal(frames[3].GetSha256(), digest[:]) {
				t.Fatal("unexpected chunks or digest")
			}
			header := &pb.MediaHeader{Name: tc.name, Mime: tc.mime, Size: size}
			if tc.actions == nil {
				if !proto.Equal(frames[0].GetMedia(), header) {
					t.Fatal("missing ordinary media header")
				}
				return
			}
			wire, err := proto.Marshal(frames[0])
			if err != nil || wire[0] != 6<<3|2 || !proto.Equal(frames[0].GetPhoto(), &pb.PhotoReply{Media: header, Actions: tc.actions}) {
				t.Fatalf("invalid photo frame: %v", frames[0])
			}
		})
	}
}
