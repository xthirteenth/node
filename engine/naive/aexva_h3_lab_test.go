package quic

import (
    "bytes"
    "context"
    "crypto/tls"
    "crypto/x509"
    "encoding/binary"
    "encoding/json"
    "fmt"
    "io"
    "net"
    "net/http"
    "os"
    "os/exec"
    "path/filepath"
    "testing"
    "time"

    "github.com/sagernet/quic-go/http3"
)

func TestAexvaHTTP3Revocation(t *testing.T) {
    bin := os.Getenv("SING_BOX_BINARY")
    if bin == "" { t.Fatal("SING_BOX_BINARY required") }
    dir := t.TempDir()
    if err := os.Chmod(dir, 0700); err != nil { t.Fatal(err) }
    cert, key := filepath.Join(dir,"cert.pem"), filepath.Join(dir,"key.pem")
    if result, err := exec.Command("openssl","req","-x509","-newkey","rsa:2048","-nodes","-days","1","-subj","/CN=localhost","-addext","subjectAltName=DNS:localhost","-keyout",key,"-out",cert).CombinedOutput(); err != nil { t.Fatalf("test certificate: %v %s",err,result) }
    pem, err := os.ReadFile(cert); if err != nil { t.Fatal(err) }
    roots := x509.NewCertPool(); if !roots.AppendCertsFromPEM(pem) { t.Fatal("bad certificate") }
    echo, err := net.Listen("tcp","127.0.0.1:0"); if err != nil {t.Fatal(err)}
    defer echo.Close()
    observed:=make(chan string,32)
    go func(){for {c,e:=echo.Accept(); if e!=nil{return}; go func(){defer c.Close(); b:=make([]byte,4096); for {n,e:=c.Read(b); if n>0 {observed<-string(b[:n]); if _,e:=c.Write(b[:n]);e!=nil{return}}; if e!=nil{return}}}()}}()
    udp,err:=net.ListenPacket("udp","127.0.0.1:0");if err!=nil{t.Fatal(err)}
    port:=udp.LocalAddr().(*net.UDPAddr).Port;udp.Close()
    socket:=filepath.Join(dir,"control.sock")
    cfg:=map[string]any{
        "log":map[string]any{"disabled":true},
        "inbounds":[]any{map[string]any{"type":"naive","tag":"naive-h3","listen":"127.0.0.1","listen_port":port,"network":"udp","quic_congestion_control":"cubic","users":[]any{},"tls":map[string]any{"enabled":true,"certificate_path":cert,"key_path":key,"min_version":"1.3"}}},
        "outbounds":[]any{map[string]any{"type":"direct","tag":"direct"}},
        "route":map[string]any{"rules":[]any{map[string]any{"ip_cidr":[]string{"127.0.0.1/32"},"port":echo.Addr().(*net.TCPAddr).Port,"action":"route","outbound":"direct"},map[string]any{"action":"reject"}}},
    }
    raw,err:=json.Marshal(cfg);if err!=nil{t.Fatal(err)}
    config:=filepath.Join(dir,"config.json");if err=os.WriteFile(config,raw,0600);err!=nil{t.Fatal(err)}
    cmd:=exec.Command(bin,"run","-c",config);cmd.Env=append(os.Environ(),"AEXVA_NAIVE_CONTROL_SOCKET="+socket);cmd.Stdout=os.Stdout;cmd.Stderr=os.Stderr
    if err=cmd.Start();err!=nil{t.Fatal(err)};defer func(){_ = cmd.Process.Kill();_ = cmd.Wait()}()
    ctl:=&http.Client{Timeout:3*time.Second,Transport:&http.Transport{DialContext:func(ctx context.Context,_,_ string)(net.Conn,error){return (&net.Dialer{}).DialContext(ctx,"unix",socket)}}}
    replace:=func(accounts string)error{
        req,e:=http.NewRequest("PUT","http://localhost/users",bytes.NewBufferString(accounts));if e!=nil{return e}
        resp,e:=ctl.Do(req);if e!=nil{return e};defer resp.Body.Close();if resp.StatusCode!=204{return fmt.Errorf("control status %d",resp.StatusCode)};return nil
    }
    accounts:=`[{"username":"42","password":"h3-test-a"},{"username":"43","password":"h3-test-b"}]`
    for i:=0;i<50;i++ {err=replace(accounts);if err==nil{break};time.Sleep(100*time.Millisecond)}
    if err!=nil{t.Fatalf("authority not ready: %v",err)}
    transport:=&http3.Transport{TLSClientConfig:&tls.Config{RootCAs:roots,ServerName:"localhost"}}
    defer transport.Close()
    type tunnel struct{ writer *io.PipeWriter; response *http.Response; cancel context.CancelFunc }
    open:=func(user,password string)*tunnel{
        t.Helper()
        ctx,cancel:=context.WithTimeout(context.Background(),30*time.Second)
        reader,writer:=io.Pipe()
        req,e:=http.NewRequestWithContext(ctx,"CONNECT",fmt.Sprintf("https://127.0.0.1:%d",port),reader);if e!=nil{cancel();t.Fatal(e)}
        req.Host=echo.Addr().String();req.ContentLength=-1
        req.Header.Set("Padding","lab-h3-padding")
        req.Header.Set("Proxy-Authorization","Basic "+basicAuth(user,password))
        resp,e:=transport.RoundTrip(req);if e!=nil{cancel();writer.Close();t.Fatalf("HTTP/3 CONNECT: %v",e)}
        return &tunnel{writer,resp,cancel}
    }
    closeTunnel:=func(tun *tunnel){tun.cancel();tun.writer.Close();tun.response.Body.Close()}
    frame:=func(message string)[]byte{b:=make([]byte,3+len(message));binary.BigEndian.PutUint16(b,uint16(len(message)));copy(b[3:],message);return b}
    send:=func(tun *tunnel,message string)error{
        if _,e:=tun.writer.Write(frame(message));e!=nil{return e}
        header:=make([]byte,3);if _,e:=io.ReadFull(tun.response.Body,header);e!=nil{return e}
        size:=int(binary.BigEndian.Uint16(header));payload:=make([]byte,size+int(header[2]));if _,e:=io.ReadFull(tun.response.Body,payload);e!=nil{return e}
        if string(payload[:size])!=message{return fmt.Errorf("unexpected echo")};return nil
    }
    bad:=open("42","wrong");if bad.response.StatusCode!=407{t.Fatalf("bad password accepted: %d",bad.response.StatusCode)};closeTunnel(bad)
    a:=open("42","h3-test-a");defer closeTunnel(a);b:=open("43","h3-test-b");defer closeTunnel(b)
    if a.response.StatusCode!=200||b.response.StatusCode!=200||a.response.ProtoMajor!=3||b.response.ProtoMajor!=3{t.Fatal("expected actual authenticated H3 CONNECT")}
    if err=send(a,"allowed-a");err!=nil{t.Fatal(err)};if err=send(b,"allowed-b");err!=nil{t.Fatal(err)}
    if err=replace(`[{"username":"43","password":"h3-test-b"}]`);err!=nil{t.Fatal(err)}
    denied:=open("42","h3-test-a");if denied.response.StatusCode!=407{t.Fatalf("revoked key accepted: %d",denied.response.StatusCode)};closeTunnel(denied)
    revoked := make(chan error,1)
    go func(){revoked<-send(a,"after-revoke")}()
    select {case err=<-revoked:if err==nil{t.Fatal("revoked active H3 stream passed data")};case <-time.After(4*time.Second):t.Fatal("revoked H3 stream did not terminate promptly")}
    if err=send(b,"surviving-user");err!=nil{t.Fatalf("unrelated H3 stream failed: %v",err)}
    for {select{case msg:=<-observed:if bytes.Contains([]byte(msg),[]byte("after-revoke")){t.Fatal("revoked payload reached destination")};default:return}}
}
func basicAuth(user,password string)string {
    req,_:=http.NewRequest("GET","http://localhost",nil);req.SetBasicAuth(user,password);return req.Header.Get("Authorization")[6:]
}
