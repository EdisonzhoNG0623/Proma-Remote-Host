#define _GNU_SOURCE
#include <arpa/inet.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/landlock.h>
#include <linux/openat2.h>
#include <linux/seccomp.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/random.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <unistd.h>

#ifndef O_PATH
#define O_PATH 010000000
#endif
#ifndef SYS_openat2
#if defined(__x86_64__)
#define SYS_openat2 437
#elif defined(__aarch64__)
#define SYS_openat2 437
#else
#error "Unsupported Linux architecture for openat2"
#endif
#endif
#ifndef RENAME_EXCHANGE
#define RENAME_EXCHANGE (1 << 1)
#endif
#ifndef SYS_landlock_create_ruleset
#define SYS_landlock_create_ruleset 444
#define SYS_landlock_add_rule 445
#define SYS_landlock_restrict_self 446
#endif
#ifndef SYS_renameat2
#if defined(__x86_64__)
#define SYS_renameat2 316
#elif defined(__aarch64__)
#define SYS_renameat2 276
#else
#error "Unsupported Linux architecture for renameat2"
#endif
#endif

#if defined(__x86_64__)
#define PROMA_AUDIT_ARCH AUDIT_ARCH_X86_64
#elif defined(__aarch64__)
#define PROMA_AUDIT_ARCH AUDIT_ARCH_AARCH64
#else
#error "Unsupported Linux architecture for seccomp"
#endif
#define RESOLVE_POLICY (RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS)
#define MAX_PATH_BYTES 4096
#define MAX_DEPTH 64

typedef struct { uint8_t data[64]; uint32_t datalen; uint64_t bitlen; uint32_t state[8]; } sha256_ctx;
static const uint32_t sha_k[64] = {
  0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
  0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
  0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
  0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
  0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
  0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
  0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
  0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2
};
#define ROTR(a,b) (((a) >> (b)) | ((a) << (32-(b))))
static void sha_transform(sha256_ctx *c, const uint8_t d[]) {
  uint32_t a,b,cc,dv,e,f,g,h,i,j,t1,t2,m[64];
  for (i=0,j=0;i<16;i++,j+=4) m[i]=((uint32_t)d[j]<<24)|((uint32_t)d[j+1]<<16)|((uint32_t)d[j+2]<<8)|d[j+3];
  for (;i<64;i++) { uint32_t s0=ROTR(m[i-15],7)^ROTR(m[i-15],18)^(m[i-15]>>3); uint32_t s1=ROTR(m[i-2],17)^ROTR(m[i-2],19)^(m[i-2]>>10); m[i]=m[i-16]+s0+m[i-7]+s1; }
  a=c->state[0]; b=c->state[1]; cc=c->state[2]; dv=c->state[3]; e=c->state[4]; f=c->state[5]; g=c->state[6]; h=c->state[7];
  for (i=0;i<64;i++) { uint32_t s1=ROTR(e,6)^ROTR(e,11)^ROTR(e,25); uint32_t ch=(e&f)^((~e)&g); t1=h+s1+ch+sha_k[i]+m[i]; uint32_t s0=ROTR(a,2)^ROTR(a,13)^ROTR(a,22); uint32_t maj=(a&b)^(a&cc)^(b&cc); t2=s0+maj; h=g;g=f;f=e;e=dv+t1;dv=cc;cc=b;b=a;a=t1+t2; }
  c->state[0]+=a;c->state[1]+=b;c->state[2]+=cc;c->state[3]+=dv;c->state[4]+=e;c->state[5]+=f;c->state[6]+=g;c->state[7]+=h;
}
static void sha_init(sha256_ctx *c) { c->datalen=0;c->bitlen=0;c->state[0]=0x6a09e667;c->state[1]=0xbb67ae85;c->state[2]=0x3c6ef372;c->state[3]=0xa54ff53a;c->state[4]=0x510e527f;c->state[5]=0x9b05688c;c->state[6]=0x1f83d9ab;c->state[7]=0x5be0cd19; }
static void sha_update(sha256_ctx *c,const uint8_t *d,size_t n){ for(size_t i=0;i<n;i++){c->data[c->datalen++]=d[i];if(c->datalen==64){sha_transform(c,c->data);c->bitlen+=512;c->datalen=0;}}}
static void sha_final(sha256_ctx *c,uint8_t h[32]){ uint32_t i=c->datalen;c->data[i++]=0x80;if(i>56){while(i<64)c->data[i++]=0;sha_transform(c,c->data);i=0;}while(i<56)c->data[i++]=0;c->bitlen+=(uint64_t)c->datalen*8;for(int j=7;j>=0;j--)c->data[56+(7-j)]=(uint8_t)(c->bitlen>>(j*8));sha_transform(c,c->data);for(i=0;i<4;i++)for(int j=0;j<8;j++)h[j*4+i]=(uint8_t)(c->state[j]>>(24-i*8));}
static void hex_digest(const uint8_t d[32], char out[65]) { static const char h[]="0123456789abcdef"; for(int i=0;i<32;i++){out[i*2]=h[d[i]>>4];out[i*2+1]=h[d[i]&15];}out[64]=0; }

static int fail(const char *code, const char *message) { fprintf(stderr,"PROMA_ERROR %s %s\n",code,message); return 2; }
static int valid_project(const char *s) { size_t n=strlen(s); if(n<1||n>64||!((s[0]>='A'&&s[0]<='Z')||(s[0]>='a'&&s[0]<='z')||(s[0]>='0'&&s[0]<='9'))) return 0; for(size_t i=1;i<n;i++) if(!((s[i]>='A'&&s[i]<='Z')||(s[i]>='a'&&s[i]<='z')||(s[i]>='0'&&s[i]<='9')||s[i]=='.'||s[i]=='_'||s[i]=='-')) return 0; return strcmp(s,".")&&strcmp(s,".."); }
static int valid_relative(const char *s) { size_t n=strlen(s), seg=0; if(n<1||n>MAX_PATH_BYTES||s[0]=='/')return 0; for(size_t i=0;i<=n;i++){char c=s[i];if(c=='\\')return 0;if(c=='/'||c==0){if(seg==0||seg>255)return 0;const char *start=s+i-seg;if((seg==1&&start[0]=='.')||(seg==2&&start[0]=='.'&&start[1]=='.'))return 0;seg=0;}else seg++;}return 1; }
static long parse_limit(const char *s) { char *end=NULL; errno=0; long value=strtol(s,&end,10); if(errno||!end||*end||value<0||value>100000000)return -1; return value; }
static int open_root(const char *root){int fd=open(root,O_RDONLY|O_DIRECTORY|O_CLOEXEC|O_NOFOLLOW);if(fd<0)return -1;struct stat st;if(fstat(fd,&st)||!S_ISDIR(st.st_mode)){close(fd);errno=ENOTDIR;return -1;}return fd;}
static int open_beneath(int dirfd,const char *path,uint64_t flags,mode_t mode){struct open_how how={.flags=flags,.mode=mode,.resolve=RESOLVE_POLICY};return (int)syscall(SYS_openat2,dirfd,path,&how,sizeof(how));}
static int open_project(int rootfd,const char *name){if(!valid_project(name)){errno=EINVAL;return -1;}return open_beneath(rootfd,name,O_RDONLY|O_DIRECTORY|O_CLOEXEC,0);}
static int write_all(int fd,const void *buffer,size_t size){const uint8_t *p=buffer;while(size){ssize_t n=write(fd,p,size);if(n<0){if(errno==EINTR)continue;return -1;}p+=n;size-=(size_t)n;}return 0;}
static int record(char kind,const char *path){size_t n=strlen(path);if(n==0||n>UINT32_MAX)return -1;uint8_t header[5]={(uint8_t)kind,(uint8_t)(n>>24),(uint8_t)(n>>16),(uint8_t)(n>>8),(uint8_t)n};return write_all(STDOUT_FILENO,header,5)||write_all(STDOUT_FILENO,path,n);}

static int list_projects(const char *root){int rootfd=open_root(root);if(rootfd<0)return fail("unsafe_path","project root unavailable");DIR *dir=fdopendir(dup(rootfd));if(!dir){close(rootfd);return fail("unsafe_path","project root unreadable");}struct dirent *e;while((e=readdir(dir))){if(!strcmp(e->d_name,".")||!strcmp(e->d_name,".."))continue;struct stat st;if(fstatat(rootfd,e->d_name,&st,AT_SYMLINK_NOFOLLOW)){closedir(dir);close(rootfd);return fail("unsafe_path","project entry changed");}if(S_ISDIR(st.st_mode)&&valid_project(e->d_name)&&record('d',e->d_name)){closedir(dir);close(rootfd);return fail("unsafe_path","project output failed");}}closedir(dir);close(rootfd);return 0;}
static int create_project(const char *root,const char *name){if(!valid_project(name))return fail("unsafe_path","invalid project name");int rootfd=open_root(root);if(rootfd<0)return fail("unsafe_path","project root unavailable");if(mkdirat(rootfd,name,0775)){int saved=errno;close(rootfd);return saved==EEXIST?fail("project_exists","project already exists"):fail("unsafe_path","project creation failed");}int projectfd=open_project(rootfd,name);if(projectfd<0||fchmod(projectfd,0775)||fsync(projectfd)){if(projectfd>=0)close(projectfd);unlinkat(rootfd,name,AT_REMOVEDIR);close(rootfd);return fail("unsafe_path","project initialization failed");}close(projectfd);if(fsync(rootfd)){close(rootfd);return fail("unsafe_path","project root sync failed");}close(rootfd);return 0;}

static int tree_visit(int dirfd,const char *prefix,int depth,long maximum,long *count){if(depth>MAX_DEPTH)return fail("unsafe_path","tree depth exceeded");DIR *dir=fdopendir(dup(dirfd));if(!dir)return fail("unsafe_path","directory unreadable");struct dirent *e;while((e=readdir(dir))){if(!strcmp(e->d_name,".")||!strcmp(e->d_name,".."))continue;char path[MAX_PATH_BYTES+1];int n=prefix[0]?snprintf(path,sizeof(path),"%s/%s",prefix,e->d_name):snprintf(path,sizeof(path),"%s",e->d_name);if(n<1||n>MAX_PATH_BYTES||!valid_relative(path)){closedir(dir);return fail("unsafe_path","invalid tree entry");}int fd=open_beneath(dirfd,e->d_name,O_PATH|O_CLOEXEC,0);if(fd<0){closedir(dir);return fail("unsafe_path","tree entry escaped or is symlink");}struct stat st;if(fstat(fd,&st)){close(fd);closedir(dir);return fail("unsafe_path","tree entry changed");}char kind;if(S_ISDIR(st.st_mode))kind='d';else if(S_ISREG(st.st_mode))kind='f';else{close(fd);closedir(dir);return fail("unsafe_path","special filesystem entry rejected");}if(++(*count)>maximum){close(fd);closedir(dir);return fail("tree_too_large","tree entry limit exceeded");}if(record(kind,path)){close(fd);closedir(dir);return fail("unsafe_path","tree output failed");}if(kind=='d'){close(fd);fd=open_beneath(dirfd,e->d_name,O_RDONLY|O_DIRECTORY|O_CLOEXEC,0);if(fd<0){closedir(dir);return fail("unsafe_path","directory changed");}int rc=tree_visit(fd,path,depth+1,maximum,count);close(fd);if(rc){closedir(dir);return rc;}}else close(fd);}closedir(dir);return 0;}
static int tree(const char *root,const char *project,const char *limit_text){long maximum=parse_limit(limit_text);if(maximum<1)return fail("unsafe_path","invalid tree limit");int rootfd=open_root(root);if(rootfd<0)return fail("unsafe_path","project root unavailable");int projectfd=open_project(rootfd,project);close(rootfd);if(projectfd<0)return fail("unsafe_path","project unavailable");long count=0;int rc=tree_visit(projectfd,"",0,maximum,&count);close(projectfd);return rc;}

static void sha_u64(sha256_ctx *ctx,uint64_t value){uint8_t bytes[8];for(int i=0;i<8;i++)bytes[i]=(uint8_t)(value>>(56-i*8));sha_update(ctx,bytes,sizeof(bytes));}
static int snapshot_visit(int dirfd,const char *prefix,int depth,long maximum,long *count,uint8_t aggregate[32]){
  if(depth>MAX_DEPTH)return fail("unsafe_path","snapshot depth exceeded");
  DIR *dir=fdopendir(dup(dirfd));if(!dir)return fail("unsafe_path","snapshot directory unreadable");
  struct dirent *e;
  while((e=readdir(dir))){
    if(!strcmp(e->d_name,".")||!strcmp(e->d_name,".."))continue;
    char path[MAX_PATH_BYTES+1];int n=prefix[0]?snprintf(path,sizeof(path),"%s/%s",prefix,e->d_name):snprintf(path,sizeof(path),"%s",e->d_name);
    if(n<1||n>MAX_PATH_BYTES||!valid_relative(path)){closedir(dir);return fail("unsafe_path","invalid snapshot entry");}
    int fd=open_beneath(dirfd,e->d_name,O_PATH|O_CLOEXEC,0);if(fd<0){closedir(dir);return fail("unsafe_path","snapshot entry escaped or is symlink");}
    struct stat st;if(fstat(fd,&st)){close(fd);closedir(dir);return fail("unsafe_path","snapshot entry changed");}
    char kind;if(S_ISDIR(st.st_mode))kind='d';else if(S_ISREG(st.st_mode))kind='f';else{close(fd);closedir(dir);return fail("unsafe_path","special snapshot entry rejected");}
    if(++(*count)>maximum){close(fd);closedir(dir);return fail("tree_too_large","snapshot entry limit exceeded");}
    sha256_ctx item;uint8_t digest[32];sha_init(&item);sha_update(&item,(const uint8_t *)&kind,1);sha_update(&item,(const uint8_t *)path,strlen(path));
    sha_u64(&item,(uint64_t)st.st_dev);sha_u64(&item,(uint64_t)st.st_ino);sha_u64(&item,(uint64_t)st.st_mode);sha_u64(&item,(uint64_t)st.st_size);
    sha_u64(&item,(uint64_t)st.st_mtim.tv_sec);sha_u64(&item,(uint64_t)st.st_mtim.tv_nsec);sha_u64(&item,(uint64_t)st.st_ctim.tv_sec);sha_u64(&item,(uint64_t)st.st_ctim.tv_nsec);
    sha_final(&item,digest);for(int i=0;i<32;i++)aggregate[i]^=digest[i];
    if(kind=='d'){close(fd);fd=open_beneath(dirfd,e->d_name,O_RDONLY|O_DIRECTORY|O_CLOEXEC,0);if(fd<0){closedir(dir);return fail("unsafe_path","snapshot directory changed");}int rc=snapshot_visit(fd,path,depth+1,maximum,count,aggregate);close(fd);if(rc){closedir(dir);return rc;}}else close(fd);
  }
  closedir(dir);return 0;
}
static int snapshot(const char *root,const char *project,const char *limit_text){
  long maximum=parse_limit(limit_text);if(maximum<1)return fail("unsafe_path","invalid snapshot limit");int rootfd=open_root(root);if(rootfd<0)return fail("unsafe_path","project root unavailable");int projectfd=open_project(rootfd,project);close(rootfd);if(projectfd<0)return fail("unsafe_path","project unavailable");
  long count=0;uint8_t aggregate[32]={0};int rc=snapshot_visit(projectfd,"",0,maximum,&count,aggregate);close(projectfd);if(rc)return rc;
  sha256_ctx final;uint8_t digest[32];char hex[65];sha_init(&final);sha_update(&final,aggregate,sizeof(aggregate));sha_u64(&final,(uint64_t)count);sha_final(&final,digest);hex_digest(digest,hex);printf("%s\n",hex);return 0;
}

static int read_guarded(const char *root,const char *project,const char *path,const char *limit_text){if(!valid_relative(path))return fail("unsafe_path","invalid path");long maximum=parse_limit(limit_text);if(maximum<0)return fail("unsafe_path","invalid read limit");int rootfd=open_root(root);if(rootfd<0)return fail("unsafe_path","project root unavailable");int projectfd=open_project(rootfd,project);close(rootfd);if(projectfd<0)return fail("unsafe_path","project unavailable");int fd=open_beneath(projectfd,path,O_RDONLY|O_CLOEXEC,0);int open_error=errno;close(projectfd);if(fd<0)return open_error==ENOENT?fail("not_found","file not found"):fail("unsafe_path","file escaped or is symlink");struct stat st;if(fstat(fd,&st)||!S_ISREG(st.st_mode)){close(fd);return fail("not_regular_file","regular file required");}if(st.st_size>maximum){close(fd);return fail("file_too_large","file exceeds limit");}uint32_t mode=htonl((uint32_t)(st.st_mode&07777));if(write_all(STDOUT_FILENO,&mode,4)){close(fd);return fail("unsafe_path","read output failed");}uint8_t buffer[65536];long total=0;for(;;){ssize_t n=read(fd,buffer,sizeof(buffer));if(n<0){if(errno==EINTR)continue;close(fd);return fail("unsafe_path","file read failed");}if(n==0)break;total+=n;if(total>maximum){close(fd);return fail("file_too_large","file grew beyond limit");}if(write_all(STDOUT_FILENO,buffer,(size_t)n)){close(fd);return fail("unsafe_path","read output failed");}}close(fd);return 0;}

static int split_parent(const char *path,char parent[MAX_PATH_BYTES+1],char base[256]){if(!valid_relative(path))return -1;const char *slash=strrchr(path,'/');if(!slash){strcpy(parent,".");strcpy(base,path);return 0;}size_t pn=(size_t)(slash-path),bn=strlen(slash+1);if(pn>MAX_PATH_BYTES||bn<1||bn>255)return -1;memcpy(parent,path,pn);parent[pn]=0;memcpy(base,slash+1,bn+1);return 0;}
static int hash_fd(int fd,long maximum,uint8_t digest[32]){if(lseek(fd,0,SEEK_SET)<0)return -1;sha256_ctx c;sha_init(&c);uint8_t buffer[65536];long total=0;for(;;){ssize_t n=read(fd,buffer,sizeof(buffer));if(n<0){if(errno==EINTR)continue;return -1;}if(!n)break;total+=n;if(total>maximum){errno=EFBIG;return -1;}sha_update(&c,buffer,(size_t)n);}sha_final(&c,digest);return 0;}
static int secure_equal_hex(const char *expected,const char *actual){if(strlen(expected)!=64)return 0;unsigned diff=0;for(int i=0;i<64;i++)diff|=(unsigned char)expected[i]^(unsigned char)actual[i];return diff==0;}
static int write_guarded(const char *root,const char *project,const char *path,const char *limit_text,const char *expected) {
  long maximum=parse_limit(limit_text);
  if(maximum<0||strlen(expected)!=64)return fail("unsafe_path","invalid write request");
  char parent[MAX_PATH_BYTES+1],base[256];
  if(split_parent(path,parent,base))return fail("unsafe_path","invalid path");
  int rootfd=open_root(root);
  if(rootfd<0)return fail("unsafe_path","project root unavailable");
  int projectfd=open_project(rootfd,project);
  close(rootfd);
  if(projectfd<0)return fail("unsafe_path","project unavailable");
  int parentfd=!strcmp(parent,".")?dup(projectfd):open_beneath(projectfd,parent,O_RDONLY|O_DIRECTORY|O_CLOEXEC,0);
  close(projectfd);
  if(parentfd<0)return fail("unsafe_path","parent escaped or is symlink");
  int current=open_beneath(parentfd,base,O_RDONLY|O_CLOEXEC,0);
  if(current<0){close(parentfd);return fail("unsafe_path","target escaped or is symlink");}
  struct stat st;
  if(fstat(current,&st)||!S_ISREG(st.st_mode)){close(current);close(parentfd);return fail("not_regular_file","regular file required");}
  uint8_t old_digest[32];
  if(hash_fd(current,maximum,old_digest)){
    int too_large=errno==EFBIG;
    close(current);close(parentfd);
    return too_large?fail("file_too_large","current file exceeds limit"):fail("unsafe_path","current file hash failed");
  }
  char old_hex[65];
  hex_digest(old_digest,old_hex);
  if(!secure_equal_hex(expected,old_hex)){close(current);close(parentfd);return fail("hash_conflict","file changed");}
  uint8_t random[8];
  if(getrandom(random,sizeof(random),0)!=(ssize_t)sizeof(random)){close(current);close(parentfd);return fail("unsafe_path","random source failed");}
  char temporary[96];
  snprintf(temporary,sizeof(temporary),".proma-tmp-%ld-%02x%02x%02x%02x%02x%02x%02x%02x",(long)getpid(),random[0],random[1],random[2],random[3],random[4],random[5],random[6],random[7]);
  int temp=openat(parentfd,temporary,O_WRONLY|O_CREAT|O_EXCL|O_CLOEXEC|O_NOFOLLOW,0600);
  if(temp<0){close(current);close(parentfd);return fail("unsafe_path","temporary file creation failed");}
  sha256_ctx next;
  sha_init(&next);
  uint8_t buffer[65536];
  long total=0;
  int rc=0;
  for(;;){
    ssize_t n=read(STDIN_FILENO,buffer,sizeof(buffer));
    if(n<0){if(errno==EINTR)continue;rc=fail("unsafe_path","input read failed");break;}
    if(!n)break;
    total+=n;
    if(total>maximum){rc=fail("file_too_large","new file exceeds limit");break;}
    sha_update(&next,buffer,(size_t)n);
    if(write_all(temp,buffer,(size_t)n)){rc=fail("unsafe_path","temporary file write failed");break;}
  }
  if(!rc&&fchown(temp,st.st_uid,st.st_gid))rc=fail("unsafe_path","ownership preservation failed");
  if(!rc&&fchmod(temp,st.st_mode&07777))rc=fail("unsafe_path","mode preservation failed");
  if(!rc&&fsync(temp))rc=fail("unsafe_path","temporary file sync failed");
  if(close(temp)&&!rc)rc=fail("unsafe_path","temporary file close failed");
  int exchanged=0;
  if(!rc&&syscall(SYS_renameat2,parentfd,temporary,parentfd,base,RENAME_EXCHANGE))rc=fail("hash_conflict","target changed before atomic save");
  else if(!rc)exchanged=1;
  if(exchanged){
    struct stat displaced;
    uint8_t displaced_digest[32];
    char displaced_hex[65];
    int same=fstatat(parentfd,temporary,&displaced,AT_SYMLINK_NOFOLLOW)==0&&displaced.st_dev==st.st_dev&&displaced.st_ino==st.st_ino;
    if(same&&hash_fd(current,maximum,displaced_digest)==0){hex_digest(displaced_digest,displaced_hex);same=secure_equal_hex(expected,displaced_hex);}
    else same=0;
    if(!same){
      if(syscall(SYS_renameat2,parentfd,temporary,parentfd,base,RENAME_EXCHANGE))rc=fail("unsafe_path","atomic save rollback failed");
      else rc=fail("hash_conflict","target changed before atomic save");
      exchanged=0;
    }
  }
  if(!rc&&fsync(parentfd)){
    if(exchanged&&syscall(SYS_renameat2,parentfd,temporary,parentfd,base,RENAME_EXCHANGE)==0){exchanged=0;(void)fsync(parentfd);}
    rc=fail("unsafe_path","parent directory sync failed");
  }
  if(!rc&&exchanged){
    if(unlinkat(parentfd,temporary,0))rc=fail("unsafe_path","replaced file cleanup failed");
    else if(fsync(parentfd))rc=fail("unsafe_path","parent cleanup sync failed");
  } else if(rc&&!exchanged) unlinkat(parentfd,temporary,0);
  close(current);
  close(parentfd);
  if(rc)return rc;
  uint8_t new_digest[32];
  char new_hex[65];
  sha_final(&next,new_digest);
  hex_digest(new_digest,new_hex);
  printf("%s %o\n",new_hex,(unsigned)(st.st_mode&07777));
  return 0;
}

static int verify_guarded(const char *root,const char *project,const char *path,int allow_missing){if(!valid_relative(path))return fail("unsafe_path","invalid path");int rootfd=open_root(root);if(rootfd<0)return fail("unsafe_path","project root unavailable");int projectfd=open_project(rootfd,project);close(rootfd);if(projectfd<0)return fail("unsafe_path","project unavailable");int fd=open_beneath(projectfd,path,O_PATH|O_CLOEXEC,0);if(fd>=0){struct stat st;int bad=fstat(fd,&st)||(!S_ISREG(st.st_mode)&&!S_ISDIR(st.st_mode));close(fd);close(projectfd);return bad?fail("unsafe_path","special filesystem entry rejected"):0;}if(!allow_missing||errno!=ENOENT){close(projectfd);return fail("unsafe_path","path escaped or is symlink");}char parent[MAX_PATH_BYTES+1],base[256];if(split_parent(path,parent,base)){close(projectfd);return fail("unsafe_path","invalid path");}(void)base;if(!strcmp(parent,".")){close(projectfd);return 0;}fd=open_beneath(projectfd,parent,O_PATH|O_DIRECTORY|O_CLOEXEC,0);close(projectfd);if(fd<0)return fail("unsafe_path","missing path parent escaped or is symlink");close(fd);return 0;}

static int landlock_add_fd(int rulesetfd,int pathfd,uint64_t access){struct landlock_path_beneath_attr attr={.allowed_access=access,.parent_fd=pathfd};return (int)syscall(SYS_landlock_add_rule,rulesetfd,LANDLOCK_RULE_PATH_BENEATH,&attr,0);}
static int landlock_add_path(int rulesetfd,const char *path,uint64_t access,int optional){int fd=open(path,O_PATH|O_CLOEXEC);if(fd<0)return optional&&errno==ENOENT?0:-1;int rc=landlock_add_fd(rulesetfd,fd,access);close(fd);return rc;}
static int install_git_landlock(int projectfd,int gitfd){
  int abi=(int)syscall(SYS_landlock_create_ruleset,NULL,0,LANDLOCK_CREATE_RULESET_VERSION);
  if(abi<1)return -1;
  uint64_t handled=LANDLOCK_ACCESS_FS_EXECUTE|LANDLOCK_ACCESS_FS_WRITE_FILE|LANDLOCK_ACCESS_FS_READ_FILE|LANDLOCK_ACCESS_FS_READ_DIR|LANDLOCK_ACCESS_FS_REMOVE_DIR|LANDLOCK_ACCESS_FS_REMOVE_FILE|LANDLOCK_ACCESS_FS_MAKE_CHAR|LANDLOCK_ACCESS_FS_MAKE_DIR|LANDLOCK_ACCESS_FS_MAKE_REG|LANDLOCK_ACCESS_FS_MAKE_SOCK|LANDLOCK_ACCESS_FS_MAKE_FIFO|LANDLOCK_ACCESS_FS_MAKE_BLOCK|LANDLOCK_ACCESS_FS_MAKE_SYM;
#ifdef LANDLOCK_ACCESS_FS_REFER
  if(abi>=2)handled|=LANDLOCK_ACCESS_FS_REFER;
#endif
#ifdef LANDLOCK_ACCESS_FS_TRUNCATE
  if(abi>=3)handled|=LANDLOCK_ACCESS_FS_TRUNCATE;
#endif
  struct landlock_ruleset_attr ruleset_attr={.handled_access_fs=handled};
  int rulesetfd=(int)syscall(SYS_landlock_create_ruleset,&ruleset_attr,sizeof(ruleset_attr),0);
  if(rulesetfd<0)return -1;
  uint64_t read_dir=LANDLOCK_ACCESS_FS_READ_FILE|LANDLOCK_ACCESS_FS_READ_DIR;
  uint64_t read_exec_file=LANDLOCK_ACCESS_FS_READ_FILE|LANDLOCK_ACCESS_FS_EXECUTE;
  int rc=landlock_add_fd(rulesetfd,projectfd,read_dir)
    ||landlock_add_fd(rulesetfd,gitfd,read_exec_file)
    ||landlock_add_path(rulesetfd,"/lib",read_dir,0)
    ||landlock_add_path(rulesetfd,"/usr/lib",read_dir,0)
    ||landlock_add_path(rulesetfd,"/lib/ld-musl-x86_64.so.1",read_exec_file,1)
    ||landlock_add_path(rulesetfd,"/lib/ld-musl-aarch64.so.1",read_exec_file,1)
    ||landlock_add_path(rulesetfd,"/lib64/ld-linux-x86-64.so.2",read_exec_file,1)
    ||landlock_add_path(rulesetfd,"/lib/x86_64-linux-gnu/ld-linux-x86-64.so.2",read_exec_file,1)
    ||landlock_add_path(rulesetfd,"/lib/ld-linux-aarch64.so.1",read_exec_file,1)
    ||landlock_add_path(rulesetfd,"/lib/aarch64-linux-gnu/ld-linux-aarch64.so.1",read_exec_file,1)
    ||landlock_add_path(rulesetfd,"/etc/ld.so.cache",LANDLOCK_ACCESS_FS_READ_FILE,1)
    ||landlock_add_path(rulesetfd,"/etc/ld-musl-x86_64.path",LANDLOCK_ACCESS_FS_READ_FILE,1)
    ||landlock_add_path(rulesetfd,"/etc/ld-musl-aarch64.path",LANDLOCK_ACCESS_FS_READ_FILE,1)
    ||landlock_add_path(rulesetfd,"/dev/null",LANDLOCK_ACCESS_FS_READ_FILE|LANDLOCK_ACCESS_FS_WRITE_FILE,0);
  if(!rc&&prctl(PR_SET_NO_NEW_PRIVS,1,0,0,0))rc=-1;
  if(!rc&&syscall(SYS_landlock_restrict_self,rulesetfd,0))rc=-1;
  close(rulesetfd);
  return rc;
}
static int install_git_limits(void){
  struct rlimit cpu={15,15},address={512ULL*1024*1024,512ULL*1024*1024},files={64,64};
  return setrlimit(RLIMIT_CPU,&cpu)||setrlimit(RLIMIT_AS,&address)||setrlimit(RLIMIT_NOFILE,&files);
}
extern char **environ;
static int install_git_exec_filter(int gitfd){
  struct sock_filter filter[]={
    BPF_STMT(BPF_LD|BPF_W|BPF_ABS,(uint32_t)offsetof(struct seccomp_data,arch)),
    BPF_JUMP(BPF_JMP|BPF_JEQ|BPF_K,(uint32_t)PROMA_AUDIT_ARCH,1,0),
    BPF_STMT(BPF_RET|BPF_K,SECCOMP_RET_KILL_PROCESS),
    BPF_STMT(BPF_LD|BPF_W|BPF_ABS,(uint32_t)offsetof(struct seccomp_data,nr)),
#if defined(__x86_64__)
    BPF_JUMP(BPF_JMP|BPF_JSET|BPF_K,0x40000000U,11,0),
#endif
    BPF_JUMP(BPF_JMP|BPF_JEQ|BPF_K,(uint32_t)__NR_execve,10,0),
    BPF_JUMP(BPF_JMP|BPF_JEQ|BPF_K,(uint32_t)__NR_execveat,1,0),
    BPF_STMT(BPF_RET|BPF_K,SECCOMP_RET_ALLOW),
    BPF_STMT(BPF_LD|BPF_W|BPF_ABS,(uint32_t)offsetof(struct seccomp_data,args[0])),
    BPF_JUMP(BPF_JMP|BPF_JEQ|BPF_K,(uint32_t)gitfd,0,6),
    BPF_STMT(BPF_LD|BPF_W|BPF_ABS,(uint32_t)(offsetof(struct seccomp_data,args[0])+4)),
    BPF_JUMP(BPF_JMP|BPF_JEQ|BPF_K,0,0,4),
    BPF_STMT(BPF_LD|BPF_W|BPF_ABS,(uint32_t)offsetof(struct seccomp_data,args[4])),
    BPF_JUMP(BPF_JMP|BPF_JEQ|BPF_K,(uint32_t)AT_EMPTY_PATH,0,2),
    BPF_STMT(BPF_LD|BPF_W|BPF_ABS,(uint32_t)(offsetof(struct seccomp_data,args[4])+4)),
    BPF_JUMP(BPF_JMP|BPF_JEQ|BPF_K,0,1,0),
    BPF_STMT(BPF_RET|BPF_K,SECCOMP_RET_ERRNO|(EPERM&SECCOMP_RET_DATA)),
    BPF_STMT(BPF_RET|BPF_K,SECCOMP_RET_ALLOW),
  };
  struct sock_fprog program={.len=(unsigned short)(sizeof(filter)/sizeof(filter[0])),.filter=filter};
  if(prctl(PR_SET_NO_NEW_PRIVS,1,0,0,0))return -1;
  return prctl(PR_SET_SECCOMP,SECCOMP_MODE_FILTER,&program);
}
static int git_exec(const char *root,const char *project,int diff,const char *path){
  if(path&&!valid_relative(path))return fail("unsafe_path","invalid git path");
  int rootfd=open_root(root);
  if(rootfd<0)return fail("unsafe_path","project root unavailable");
  int projectfd=open_project(rootfd,project);
  close(rootfd);
  if(projectfd<0)return fail("unsafe_path","project unavailable");
  if(fchdir(projectfd)){close(projectfd);return fail("unsafe_path","project cwd failed");}
  int rawgitfd=open("/usr/bin/git",O_PATH|O_CLOEXEC|O_NOFOLLOW);
  if(rawgitfd<0){close(projectfd);return fail("git_failed","git executable unavailable");}
  int gitfd=fcntl(rawgitfd,F_DUPFD_CLOEXEC,127);
  close(rawgitfd);
  if(gitfd<0){close(projectfd);return fail("git_failed","dedicated git descriptor unavailable");}
  clearenv();
  setenv("HOME","/nonexistent",1);setenv("PATH","/usr/bin:/bin",1);setenv("LANG","C.UTF-8",1);setenv("LC_ALL","C.UTF-8",1);
  setenv("GIT_CONFIG_NOSYSTEM","1",1);setenv("GIT_CONFIG_GLOBAL","/dev/null",1);setenv("GIT_ATTR_NOSYSTEM","1",1);setenv("GIT_TERMINAL_PROMPT","0",1);setenv("GIT_OPTIONAL_LOCKS","0",1);
  char *status_argv[]={"/usr/bin/git","--no-pager","-c","core.fsmonitor=false","-c","core.preloadIndex=false","-c","index.threads=1","-c","color.ui=false","-c","core.hooksPath=/dev/null","--git-dir=.git","--work-tree=.","--no-optional-locks","status","--porcelain=v2","-z","--untracked-files=all","--",NULL};
  char *diff_all_argv[]={"/usr/bin/git","--no-pager","-c","core.fsmonitor=false","-c","core.preloadIndex=false","-c","index.threads=1","-c","color.ui=false","-c","core.hooksPath=/dev/null","--git-dir=.git","--work-tree=.","--no-optional-locks","diff","--no-ext-diff","--no-textconv","--unified=3","--",NULL};
  char *diff_path_argv[]={"/usr/bin/git","--no-pager","-c","core.fsmonitor=false","-c","core.preloadIndex=false","-c","index.threads=1","-c","color.ui=false","-c","core.hooksPath=/dev/null","--git-dir=.git","--work-tree=.","--no-optional-locks","diff","--no-ext-diff","--no-textconv","--unified=3","--",(char *)path,NULL};
  if(install_git_landlock(projectfd,gitfd)){close(gitfd);close(projectfd);return fail("git_failed","Landlock filesystem sandbox unavailable");}
  close(projectfd);
  if(install_git_limits()){close(gitfd);return fail("git_failed","git resource limits unavailable");}
  if(install_git_exec_filter(gitfd)){close(gitfd);return fail("git_failed","seccomp child-exec filter unavailable");}
  char **selected=diff?(path?diff_path_argv:diff_all_argv):status_argv;
  syscall(SYS_execveat,gitfd,"",selected,environ,AT_EMPTY_PATH);
  close(gitfd);
  return fail("git_failed","git executable unavailable");
}

int main(int argc,char **argv){if(argc<2)return fail("unsafe_path","missing operation");const char *op=argv[1];if(!strcmp(op,"list-projects")&&argc==3)return list_projects(argv[2]);if(!strcmp(op,"create-project")&&argc==4)return create_project(argv[2],argv[3]);if(!strcmp(op,"tree")&&argc==5)return tree(argv[2],argv[3],argv[4]);if(!strcmp(op,"snapshot")&&argc==5)return snapshot(argv[2],argv[3],argv[4]);if(!strcmp(op,"read")&&argc==6)return read_guarded(argv[2],argv[3],argv[4],argv[5]);if(!strcmp(op,"write")&&argc==7)return write_guarded(argv[2],argv[3],argv[4],argv[5],argv[6]);if(!strcmp(op,"verify")&&argc==5)return verify_guarded(argv[2],argv[3],argv[4],0);if(!strcmp(op,"verify-missing-leaf")&&argc==5)return verify_guarded(argv[2],argv[3],argv[4],1);if(!strcmp(op,"git-status")&&argc==4)return git_exec(argv[2],argv[3],0,NULL);if(!strcmp(op,"git-diff")&&(argc==4||argc==5))return git_exec(argv[2],argv[3],1,argc==5?argv[4]:NULL);return fail("unsafe_path","invalid operation or argument count");}
