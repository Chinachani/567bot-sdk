package bot567

import (
	"bytes"
	"image"
	"image/jpeg"
	"testing"

	pb "github.com/Chinachani/567bot-protocol/bot567/v2"
	"google.golang.org/protobuf/proto"
)

func thumbnail(t *testing.T, width, height int) []byte {
	t.Helper()
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, image.NewRGBA(image.Rect(0, 0, width, height)), nil); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestReadImageInput(t *testing.T) {
	data := thumbnail(t, 320, 1)
	for _, input := range []*pb.ImageInput{nil, {}, {Unavailable: true}, {Jpeg: data}} {
		event := &pb.Event{Content: &pb.Event_Text{Text: "/photo"}, ImageHandle: "opaque", ImageInput: input}
		wire, err := proto.Marshal(event)
		if err != nil {
			t.Fatal(err)
		}
		var received pb.Event
		if err := proto.Unmarshal(wire, &received); err != nil {
			t.Fatal(err)
		}
		got, err := ReadImageInput(&received)
		if err != nil || !proto.Equal(got, input) {
			t.Fatalf("incorrect input after round trip, error: %v", err)
		}
		if len(got.GetJpeg()) > 0 {
			got.Jpeg[0] = 0
			if !bytes.Equal(received.ImageInput.Jpeg, data) {
				t.Fatal("result aliases the event")
			}
		}
	}
}

func TestImageInputLimits(t *testing.T) {
	data := thumbnail(t, 1, 320)
	padded := func(size int) []byte {
		return bytes.Join([][]byte{data[:2], bytes.Repeat([]byte{0xff}, size-len(data)), data[2:]}, nil)
	}
	event := &pb.Event{Content: &pb.Event_Text{Text: "/photo"}, ImageInput: &pb.ImageInput{Jpeg: padded(32768)}}
	if got, err := ReadImageInput(event); err != nil || !bytes.Equal(got.GetJpeg(), event.ImageInput.Jpeg) {
		t.Fatalf("rejected maximum size: %v", err)
	}
	metadata := bytes.Join([][]byte{data[:2], []byte("\xff\xe1\x00\x06Exif"), data[2:]}, nil)
	for _, invalid := range [][]byte{
		[]byte("invalid"), {0xff, 0xd8, 0xff, 0xd9}, data[:len(data)-1], bytes.Repeat(data, 2),
		metadata, padded(32769), thumbnail(t, 321, 1), thumbnail(t, 1, 321),
	} {
		event.ImageInput.Jpeg = invalid
		if got, err := ReadImageInput(event); err == nil || got != nil {
			t.Fatal("accepted invalid thumbnail")
		}
	}
	event.ImageInput = &pb.ImageInput{Jpeg: data, Unavailable: true}
	if got, err := ReadImageInput(event); err == nil || got != nil {
		t.Fatal("accepted unavailable image with bytes")
	}
	event.ImageInput.Unavailable = false
	event.Content = &pb.Event_Handler{Handler: "again"}
	if got, err := ReadImageInput(event); err == nil || got != nil {
		t.Fatal("accepted image on callback")
	}
}
