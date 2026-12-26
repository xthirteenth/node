package naive

import (
    "context"
    "crypto/subtle"
    "encoding/json"
    "errors"
    "io"
    "net"
    "net/http"
    "os"
    "path/filepath"
    "regexp"
    "sort"
    "sync"
    "sync/atomic"
    "time"
)

// A private, process-local authority. The listener starts empty, never from
// stale persisted credentials. The Unix socket is not exposed to the network.
type aexvaAuthority struct {
    mu sync.Mutex
    users map[string]string
    sessions map[*aexvaSession]string
    server *http.Server
    listener net.Listener
}
type aexvaAccount struct { Username string `json:"username"`; Password string `json:"password"` }
type aexvaSession struct { revoked atomic.Bool; mu sync.Mutex; finished bool; interrupt func() }
func (s *aexvaSession) stop(){s.mu.Lock();defer s.mu.Unlock();if !s.finished {s.interrupt()}}
var aexvaUserID = regexp.MustCompile(`^[1-9][0-9]{0,18}$`)

func newAexvaAuthority() *aexvaAuthority {
    return &aexvaAuthority{users: make(map[string]string), sessions: make(map[*aexvaSession]string)}
}
func (a *aexvaAuthority) admit(user, password string, stop func()) (*aexvaSession, bool) {
    a.mu.Lock(); defer a.mu.Unlock()
    expected, ok := a.users[user]
    if !ok || subtle.ConstantTimeCompare([]byte(expected), []byte(password)) != 1 { return nil, false }
    session := &aexvaSession{interrupt: stop}
    a.sessions[session] = user
    return session, true
}
func (a *aexvaAuthority) release(s *aexvaSession) { a.mu.Lock(); delete(a.sessions,s); a.mu.Unlock(); s.mu.Lock();s.finished=true;s.mu.Unlock() }
func (a *aexvaAuthority) replace(accounts []aexvaAccount) error {
    next := make(map[string]string,len(accounts))
    for _, user := range accounts {
        if !aexvaUserID.MatchString(user.Username) || len(user.Password)==0 || len(user.Password)>256 { return errors.New("invalid account") }
        if _, exists:=next[user.Username]; exists { return errors.New("duplicate account") }
        next[user.Username]=user.Password
    }
    a.mu.Lock()
    var revoke []*aexvaSession
    for s, user := range a.sessions {
        if next[user] != a.users[user] {
            s.revoked.Store(true); delete(a.sessions,s); revoke=append(revoke,s)
        }
    }
    a.users=next
    a.mu.Unlock()
    for _, s := range revoke { s.stop() }
    return nil
}
func (a *aexvaAuthority) active() []string {
    a.mu.Lock(); defer a.mu.Unlock()
    set:=make(map[string]bool)
    for s,user:=range a.sessions { if !s.revoked.Load() {set[user]=true} }
    users:=make([]string,0,len(set)); for user:=range set {users=append(users,user)}; sort.Strings(users); return users
}
func (a *aexvaAuthority) start(path string) error {
    info,err:=os.Stat(filepath.Dir(path)); if err!=nil || !info.IsDir() || info.Mode().Perm()&0077!=0 {return errors.New("Naive control directory must be private")}
    if _,err=os.Lstat(path); !os.IsNotExist(err) { return errors.New("Naive control socket already exists") }
    listener,err:=net.Listen("unix",path); if err!=nil {return err}; if err=os.Chmod(path,0600);err!=nil {listener.Close();return err}
    a.listener=listener
    a.server=&http.Server{ReadHeaderTimeout:5*time.Second,ReadTimeout:15*time.Second,WriteTimeout:15*time.Second,Handler:http.HandlerFunc(func(w http.ResponseWriter,r *http.Request){
        if r.URL.Path!="/users" {http.NotFound(w,r);return}
        switch r.Method {
        case http.MethodGet: w.Header().Set("Content-Type","application/json"); json.NewEncoder(w).Encode(struct{Active []string `json:"active"`}{a.active()})
        case http.MethodPut:
            var users []aexvaAccount
            d:=json.NewDecoder(http.MaxBytesReader(w,r.Body,32<<20));d.DisallowUnknownFields()
            if err:=d.Decode(&users);err!=nil || users==nil || d.Decode(new(any))!=io.EOF {http.Error(w,"invalid snapshot",400);return}
            if err:=a.replace(users);err!=nil {http.Error(w,"invalid snapshot",400);return};w.WriteHeader(http.StatusNoContent)
        default:w.WriteHeader(http.StatusMethodNotAllowed)
        }
    })}
    go a.server.Serve(listener); return nil
}
func (a *aexvaAuthority) close() error {
    _=a.replace(nil)
    if a.server!=nil {return a.server.Close()};return nil
}

// Never hand the underlying connection to fast-path unwrappers. Revoked
// streams reject subsequent reads and writes even if the router is draining.
type aexvaAuthorizedConn struct {net.Conn; session *aexvaSession}
func (c *aexvaAuthorizedConn) Read(p []byte)(int,error){if c.session.revoked.Load(){return 0,net.ErrClosed}; n,e:=c.Conn.Read(p);if c.session.revoked.Load(){return 0,net.ErrClosed};return n,e}
func (c *aexvaAuthorizedConn) Write(p []byte)(int,error){if c.session.revoked.Load(){return 0,net.ErrClosed};return c.Conn.Write(p)}
func (c *aexvaAuthorizedConn) NeedAdditionalReadDeadline() bool {return true}

func aexvaInterrupt(cancel context.CancelFunc,w http.ResponseWriter,r *http.Request) func(){
    return func(){cancel(); controller:=http.NewResponseController(w); _=controller.SetReadDeadline(time.Now()); _=controller.SetWriteDeadline(time.Now()); _=r.Body.Close()}
}
