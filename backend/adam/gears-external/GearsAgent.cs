using System; using System.Diagnostics; using System.Runtime.InteropServices; using System.Text; using System.Globalization;
using System.Collections.Generic; using System.Net; using System.Net.Sockets; using System.Threading; using System.IO;
// GearsAgent: persistent perception + order server for Gears Of War Redux (32-bit).
// Attaches once, resolves ProcessEvent (base+0x881E60) + verb UFunctions, serves a line protocol on TCP.
// Perception: newline-JSON snapshot. Orders: proven ProcessEvent verbs via a transient main-thread hook.
// Protocol (one command per line, JSON reply per line):
//   perceive
//   order focusfire <team> <player|0xPawn>     order smoke [team]      order melee <team>
//   order charge <team>    order moveto <team> <player|0xPawn>    order movepoint <team> <x> <y> <z>
//   hold focusfire <team> <player|0xPawn>       hold off       ping       resolve
//   score                                 -> {teams:[{index,score}],players:[{name,team,score,deaths,human?,extra?}]}
//   say <who|none> <text...>              -> in-game chat via GameInfo.Broadcast(sender,'text','Say')
//   saymsg <text...>                      -> fallback: print to the human's HUD via WarPC.ClientMessage
// team = cog | geist | enemy | all   (enemy = opposite of the human's team)
// score/say offsets are SELF-CALIBRATING: property offsets are read from the game's own UProperty
// objects, anchored on the one offset we know cold (PRI.PlayerName @ 0x1DC, proven by setname).
class GearsAgent {
  [DllImport("kernel32.dll",SetLastError=true)] static extern IntPtr OpenProcess(uint a,bool i,int pid);
  [DllImport("kernel32.dll",SetLastError=true)] static extern IntPtr VirtualAllocEx(IntPtr h,IntPtr addr,uint size,uint type,uint prot);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool VirtualFreeEx(IntPtr h,IntPtr addr,uint size,uint type);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool WriteProcessMemory(IntPtr h,IntPtr addr,byte[] buf,int sz,out int written);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool ReadProcessMemory(IntPtr h,IntPtr addr,byte[] buf,int sz,out int read);
  [DllImport("kernel32.dll",SetLastError=true)] static extern IntPtr OpenThread(uint a,bool i,int tid);
  [DllImport("kernel32.dll",SetLastError=true)] static extern uint SuspendThread(IntPtr h);
  [DllImport("kernel32.dll",SetLastError=true)] static extern int ResumeThread(IntPtr h);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetThreadContext(IntPtr h,byte[] ctx);
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll")] static extern int VirtualQueryEx(IntPtr h,IntPtr addr,out MBI mbi,int len);
  [DllImport("winmm.dll",CharSet=CharSet.Auto)] static extern bool PlaySound(string snd,IntPtr h,uint flags);
  const uint SND_ASYNC=0x0001, SND_FILENAME=0x00020000, SND_NODEFAULT=0x0002;
  [StructLayout(LayoutKind.Sequential)] struct MBI { public IntPtr BaseAddress,AllocationBase; public int AllocationProtect; public IntPtr RegionSize; public int State,Protect,Type; }
  const int MEM_COMMIT=0x1000; const uint MEM_RESERVE=0x2000, MEM_RELEASE=0x8000, PAGE_RWX=0x40, PROC_ALL=0x1F0FFF;
  const uint THREAD_SUSRES=0x0002, THREAD_GETCTX=0x0008, CONTEXT_CONTROL=0x00010001; const int CTXSIZE=716, EIPOFF=0xB8;
  const long IMG_LO=0x10900000, IMG_HI=0x1279A000;
  const int PENDING=0,OBJ=4,FUNC=8,PARMS=0xC,RESULT=0x10,STATUS=0x14,DONE=0x18,SIG=0x1C,SAVEDESP=0x20,GATEWAY=0x100,HOOK=0x140,PARMBUF=0x300;
  const uint SIGVAL=0x484D4441;
  static readonly byte[] STOLEN = {0x55,0x8B,0xEC,0x6A,0xFF};

  static IntPtr H; static int Pid; static long BaseA, PE, GNames, GData, Hdr;
  static Dictionary<string,long> Fn = new Dictionary<string,long>();
  static Dictionary<uint,string> cc = new Dictionary<uint,string>();
  static readonly object HookLock = new object();
  static volatile bool HoldRun=false; static Thread HoldThread; static string HoldSpec="";
  static long Cave=0;                 // persistent main-thread code cave — allocated once, reused every order
  static int HoldMs=800;              // hold re-assert interval (was 150ms — that hammered the AI; validated + slowed)
  // ---- score/say state. Per-PROCESS caches (cleared in Resolve): live object addresses.
  // BUILD-stable caches (kept across processes): property byte offsets + the UProperty layout position.
  static Dictionary<string,long> ClsIdx=null;                     // class name -> UClass object (per process)
  static HashSet<uint> PriCls=null, TeamCls=null;                 // instance-class addr sets for PRI/TeamInfo chains (per process)
  static long GameInfoObj=0;                                      // live GameInfo instance (per process)
  static List<long> KdPris=null; static long KdHumanPri=0; static int KdHumanTeam=-1;   // cached PRI list for the cheap `kd` poll
  static Dictionary<string,long> NameIdx=new Dictionary<string,long>();  // FName reverse lookup (per process — table order is load order)
  static Dictionary<string,int[]> POff=new Dictionary<string,int[]>();   // "PRI.Score" -> [byteOffset, type(0=float,1=int,2=other)]
  static int PropOffPos=-1;                                       // position of the Offset field inside a UProperty object

  static IntPtr P(long a){ return new IntPtr(unchecked((int)(uint)a)); }
  static uint U32(long a){ var b=new byte[4]; int rd; if(!ReadProcessMemory(H,P(a),b,4,out rd)||rd<4) return 0; return BitConverter.ToUInt32(b,0); }
  static float F32(long a){ var b=new byte[4]; int rd; if(!ReadProcessMemory(H,P(a),b,4,out rd)||rd<4) return 0; return BitConverter.ToSingle(b,0); }
  // a pawn safe to issue a MUTATING order to: valid object + alive (skips dead/respawning bots that crash on mutation)
  static bool AlivePawn(long p){ if(p<0x100000||p>0xF0000000) return false; uint vt=U32(p); if(vt<IMG_LO||vt>=IMG_HI) return false; float h=F32(p+0x88); return h>0.5f && h<5000f; }
  static void W32(long a,uint v){ var b=BitConverter.GetBytes(v); int w; WriteProcessMemory(H,P(a),b,4,out w); }
  static void PutU32(byte[] b,int off,uint v){ b[off]=(byte)v;b[off+1]=(byte)(v>>8);b[off+2]=(byte)(v>>16);b[off+3]=(byte)(v>>24); }
  static void AddU32(List<byte> b,uint v){ b.Add((byte)v); b.Add((byte)(v>>8)); b.Add((byte)(v>>16)); b.Add((byte)(v>>24)); }
  static long PHex(string s){ if(s.StartsWith("0x")||s.StartsWith("0X"))s=s.Substring(2); return long.Parse(s,NumberStyles.HexNumber); }
  static string NameOf(long idx){ if(idx<0||idx>400000) return "?"; long e=U32(GNames+idx*4); if(e==0)return "?"; var b=new byte[96];int rd; ReadProcessMemory(H,P(e+0x10),b,96,out rd); var sb=new StringBuilder(); for(int i=0;i+1<rd;i+=2){char c=(char)(b[i]|(b[i+1]<<8)); if(c==0)break; sb.Append(c);} return sb.ToString(); }
  static string ClassOf(uint o){ if(o==0)return "-"; uint vt=U32(o); if(vt<IMG_LO||vt>=IMG_HI)return "-"; uint cls=U32((long)o+0x34); string s; if(cc.TryGetValue(cls,out s))return s; s=NameOf(U32((long)cls+0x2C)); cc[cls]=s; return s; }
  static string NameField(uint o){ return NameOf(U32((long)o+0x2C)); }
  static Process PickGame(){ var pa=Process.GetProcessesByName("Gears Of War Redux"); Process best=null; long bw=-1; foreach(var p in pa) if(p.WorkingSet64>bw){bw=p.WorkingSet64;best=p;} return best; }
  static void EachRegion(Func<long,byte[],int,bool> f){ long addr=0x10000,max=0xFFFF0000; while(addr<max){ MBI m; if(VirtualQueryEx(H,P(addr),out m,Marshal.SizeOf(typeof(MBI)))==0){addr+=0x1000;continue;} long b=m.BaseAddress.ToInt64()&0xFFFFFFFF, rs=m.RegionSize.ToInt64()&0xFFFFFFFF; if(rs<=0){addr+=0x1000;continue;} bool ok=(m.State==MEM_COMMIT)&&((m.Protect&0xE6)!=0)&&((m.Protect&0x101)==0); if(ok&&rs<0x8000000){ var buf=new byte[rs]; int rd; if(ReadProcessMemory(H,P(b),buf,(int)rs,out rd)&&rd>0){ if(f(b,buf,rd)) return; } } addr=b+rs; } }

  // ---- resolution ----
  static readonly string[] Wanted = { "WarAI_Drone.SetEnemy","WarPawn.StartMeleeAttack","WarPawn.Charge","WarAI_Drone.SetMoveGoal","WarAI_Drone.SetMovePoint","Weap_SmokeGrenade.ThrowGrenade","GameInfo.Broadcast","PlayerController.ClientMessage" };
  static bool Resolve(out string err){
    err=null; var proc=PickGame(); if(proc==null){ err="game not running"; return false; }
    Pid=proc.Id; try { BaseA=proc.MainModule.BaseAddress.ToInt64()&0xFFFFFFFF; } catch { BaseA=IMG_LO; }
    PE=BaseA+0x881E60; H=OpenProcess(PROC_ALL,false,Pid); if(H==IntPtr.Zero){ err="OpenProcess failed"; return false; }
    cc.Clear(); GData=0; GNames=0; Hdr=0; Cave=0;   // new process handle -> old cave is invalid, re-alloc lazily
    ClsIdx=null; PriCls=null; TeamCls=null; GameInfoObj=0; NameIdx.Clear(); KdPris=null; KdHumanPri=0; KdHumanTeam=-1;   // per-process addr caches (POff/PropOffPos are build-stable, keep)
    EachRegion((b,buf,rd)=>{ for(int j=0;j<=rd-12;j+=4){ uint data=BitConverter.ToUInt32(buf,j),cnt=BitConverter.ToUInt32(buf,j+4),cap=BitConverter.ToUInt32(buf,j+8); if(cnt>=50000&&cnt<=500000&&cap>cnt&&cap<=cnt*2+64&&data>=0x100000&&(data&3)==0){ int good=0,nn=0; for(int k=0;k<40;k++){uint p=U32((long)data+k*4);if(p==0)continue;nn++;uint vt=U32(p);if(vt>=IMG_LO&&vt<IMG_HI)good++;} if(nn>=20&&good>=30){GData=data;Hdr=b+j;return true;} } } return false; });
    byte[] ip=Encoding.Unicode.GetBytes("IntProperty"); long entry=0; EachRegion((b,buf,rd)=>{ for(int j=0;j<=rd-ip.Length;j++){int k=0;for(;k<ip.Length;k++)if(buf[j+k]!=ip[k])break; if(k==ip.Length){long s=b+j; if(U32(s-0x10)==2){entry=s-0x10;return true;}}} return false; });
    uint tgt=(uint)entry; EachRegion((b,buf,rd)=>{ for(int j=0;j<=rd-4;j+=4){ if(BitConverter.ToUInt32(buf,j)==tgt){ long cand=(b+j)-8; GNames=cand; if(NameOf(0)=="None") return true; } } return false; });
    if(GData==0||GNames==0||NameOf(2)!="IntProperty"){ err="resolve failed (GData=0x"+GData.ToString("X")+" GNames=0x"+GNames.ToString("X")+")"; return false; }
    // PE prologue guard
    byte[] pe=new byte[5]; int rd2; ReadProcessMemory(H,P(PE),pe,5,out rd2);
    if(!(pe[0]==0x55&&pe[1]==0x8B&&pe[2]==0xEC)){ err="PE prologue bad (patched?)"; return false; }
    // build function map
    Fn.Clear(); var want=new HashSet<string>(Wanted); long count=U32(Hdr+4);
    for(long i=0;i<count && Fn.Count<want.Count;i++){ uint obj=U32(GData+i*4); if(obj==0)continue; uint vt=U32(obj); if(vt<IMG_LO||vt>=IMG_HI)continue; if(ClassOf(obj)!="Function")continue; uint outer=U32((long)obj+0x28); if(outer==0)continue; string key=NameField(outer)+"."+NameField(obj); if(want.Contains(key)&&!Fn.ContainsKey(key)) Fn[key]=obj; }
    return true;
  }
  // cheap validity check: GNames still resolves + GObjects array still holds live objects + the function
  // map actually resolved. The Fn.Count guard is critical: an in-match re-resolve can lock onto a plausible-
  // but-wrong object table that still perceives some pawns yet resolves ZERO functions (fns:0) — without this
  // check Sane() returned true and EnsureLive never recovered, silently killing ALL orders AND say/chat.
  static bool Sane(){ if(GNames==0||GData==0||Hdr==0||H==IntPtr.Zero) return false; if(NameOf(2)!="IntProperty") return false; if(Fn.Count==0) return false; long count=U32(Hdr+4); if(count<10000||count>600000) return false; int valid=0,tot=0; long step=count/40; if(step<1)step=1; for(long i=0;i<count&&tot<40;i+=step){ uint o=U32(GData+i*4); tot++; if(o==0)continue; uint vt=U32(o); if(vt>=IMG_LO&&vt<IMG_HI)valid++; } return valid>=10; }
  // fetch a UFunction by key, re-resolving once if it isn't in the map (covers a partial resolve where
  // orders resolved but Broadcast/ClientMessage didn't).
  static bool GetFn(string key, out long f){ if(Fn.TryGetValue(key,out f)) return true; string e; Resolve(out e); return Fn.TryGetValue(key,out f); }
  static readonly object ResolveLock=new object();
  static bool LockedResolve(out string err){ lock(ResolveLock){ return Resolve(out err); } }   // serialize resolves (watchdog + handlers)
  static bool EnsureLive(out string err){ err=null; var proc=PickGame(); if(proc==null){ err="game not running"; return false; } if(proc.Id!=Pid || H==IntPtr.Zero) return LockedResolve(out err); if(!Sane()) return LockedResolve(out err); return true; }
  // Background auto-resolve: on a fresh game launch the agent often attaches while the map is still loading
  // and locks onto a wrong object table (fns=0) — which used to require a manual agent restart ("Adam won't
  // join"). This thread keeps re-resolving every few seconds whenever a game is running but the function map
  // is empty/insane, so it self-heals within seconds once the match finishes loading. No manual restart.
  static void ResolveWatchdog(){ while(true){ try{ Thread.Sleep(2500); var p=PickGame(); if(p==null) continue; if(p.Id!=Pid || H==IntPtr.Zero || Fn.Count==0 || !Sane()){ string e; bool ok=LockedResolve(out e); if(ok && Fn.Count>0) Console.WriteLine("[watchdog] resolved pid="+Pid+" fns="+Fn.Count); } }catch{} } }

  // ---- perception ----
  static string J(string s){ if(s==null)return "null"; var sb=new StringBuilder("\""); foreach(char c in s){ if(c=='"'||c=='\\')sb.Append('\\'); sb.Append(c);} sb.Append('"'); return sb.ToString(); }
  static string Team(string cls){ if(cls.IndexOf("COG")>=0)return "COG"; if(cls.IndexOf("Geist")>=0||cls.IndexOf("Locust")>=0)return "GEIST"; return "?"; }
  static string Perceive(){
    long count=U32(Hdr+4); var sb=new StringBuilder(); sb.Append("{\"ok\":true,\"pid\":"+Pid+",\"base\":\"0x"+BaseA.ToString("X")+"\",\"tick\":"+DateTime.UtcNow.Ticks/10000+",");
    string humanTeam="COG"; var bots=new List<string>(); string self="null";
    for(long i=0;i<count;i++){ uint obj=U32(GData+i*4); if(obj==0)continue; uint vt=U32(obj); if(vt<IMG_LO||vt>=IMG_HI)continue; string cls=ClassOf(obj); if(cls.IndexOf("Pawn")<0)continue; string nm=NameField(obj); if(nm.StartsWith("Default__")||cls.IndexOf("FX")>=0)continue;
      uint ctrl=U32((long)obj+0x60); uint health=U32((long)obj+0x88); uint enemy=U32((long)obj+0x1D4);
      float x=F32((long)obj+0xE4),y=F32((long)obj+0xE8),z=F32((long)obj+0xEC);
      string ctrlCls=ctrl!=0?ClassOf(ctrl):"-"; string team=Team(cls);
      string rec="{\"pawn\":\"0x"+obj.ToString("X")+"\",\"class\":"+J(cls)+",\"team\":"+J(team)+",\"health\":"+HealthPct(health)+",\"pos\":["+((int)x)+","+((int)y)+","+((int)z)+"],\"ctrl\":\"0x"+ctrl.ToString("X")+"\",\"ai\":"+J(ctrlCls)+",\"enemy\":\"0x"+enemy.ToString("X")+"\"}";
      if(ctrlCls=="WarPC"){ self=rec; humanTeam=team; } else bots.Add(rec);
    }
    sb.Append("\"humanTeam\":"+J(humanTeam)+",\"self\":"+self+",\"bots\":["+string.Join(",",bots.ToArray())+"]}");
    return sb.ToString();
  }
  static string HealthPct(uint h){ // health stored as float (0x42C80000=100)
    float f=BitConverter.ToSingle(BitConverter.GetBytes(h),0); if(f>=0&&f<=1000) return ((int)f).ToString(); return "0"; }

  // ---- collect targets by team ----
  static void Collect(string team, out List<long> pawns, out List<long> ctrls, out long human){
    pawns=new List<long>(); ctrls=new List<long>(); human=0; long count=U32(Hdr+4); string humanTeam="COG"; var all=new List<long[]>();
    for(long i=0;i<count;i++){ uint obj=U32(GData+i*4); if(obj==0)continue; uint vt=U32(obj); if(vt<IMG_LO||vt>=IMG_HI)continue; string cls=ClassOf(obj); if(cls.IndexOf("Pawn")<0)continue; string nm=NameField(obj); if(nm.StartsWith("Default__")||cls.IndexOf("FX")>=0)continue; uint ctrl=U32((long)obj+0x60); string ctrlCls=ctrl!=0?ClassOf(ctrl):"-"; string t=Team(cls); if(ctrlCls=="WarPC"){ human=obj; humanTeam=t; } all.Add(new long[]{obj,ctrl,(t=="COG")?0:1,(ctrlCls.StartsWith("WarAI"))?1:0}); }
    int htk=(humanTeam=="COG")?0:1;
    foreach(var a in all){ if(a[3]!=1) continue; /* AI-controlled bots only, never the human */ bool isCog=a[2]==0; string tt=isCog?"cog":"geist"; bool match = team=="all" || team==tt || (team=="enemy" && ((a[2]==0)!=(htk==0))); if(match){ pawns.Add(a[0]); if(a[1]!=0) ctrls.Add(a[1]); } }
  }

  static long FindHuman(){ long count=U32(Hdr+4); for(long i=0;i<count;i++){ uint obj=U32(GData+i*4); if(obj==0)continue; uint vt=U32(obj); if(vt<IMG_LO||vt>=IMG_HI)continue; string cls=ClassOf(obj); if(cls.IndexOf("Pawn")<0)continue; uint ctrl=U32((long)obj+0x60); if(ctrl!=0 && ClassOf(ctrl)=="WarPC") return obj; } return 0; }
  // "who" = team keyword (cog|geist|enemy|all) OR a single bot pawn "0xADDR"
  static void WhoTargets(string who, out System.Collections.Generic.List<long> pawns, out System.Collections.Generic.List<long> ctrls, out long human){
    who=who.ToLowerInvariant();
    if(who.StartsWith("0x")){ long p=PHex(who); pawns=new System.Collections.Generic.List<long>(); pawns.Add(p); ctrls=new System.Collections.Generic.List<long>(); uint c=U32(p+0x60); if(c!=0) ctrls.Add(c); human=FindHuman(); }
    else Collect(who, out pawns, out ctrls, out human);
  }

  // ---- main-thread order harness (transient hook) ----
  static byte[] BuildHook(long C){ var b=new List<byte>(); long pending=C+PENDING,obj=C+OBJ,func=C+FUNC,parms=C+PARMS,result=C+RESULT,status=C+STATUS,done=C+DONE,savedesp=C+SAVEDESP,gw=C+GATEWAY;
    b.Add(0x83);b.Add(0x3D);AddU32(b,(uint)pending);b.Add(0x00); b.Add(0x75); int jne=b.Count; b.Add(0);
    int after=b.Count; b.AddRange(STOLEN); int e9=b.Count; b.Add(0xE9); AddU32(b,(uint)((PE+5)-(C+HOOK+e9+5)));
    int doo=b.Count; b[jne]=(byte)(doo-(jne+1));
    b.Add(0xC7);b.Add(0x05);AddU32(b,(uint)pending);AddU32(b,0); b.Add(0x60);b.Add(0x9C);
    b.Add(0x89);b.Add(0x25);AddU32(b,(uint)savedesp); b.Add(0x8B);b.Add(0x0D);AddU32(b,(uint)obj);
    b.Add(0xFF);b.Add(0x35);AddU32(b,(uint)result); b.Add(0xFF);b.Add(0x35);AddU32(b,(uint)parms); b.Add(0xFF);b.Add(0x35);AddU32(b,(uint)func);
    b.Add(0xB8);AddU32(b,(uint)gw); b.Add(0xFF);b.Add(0xD0); b.Add(0x8B);b.Add(0x25);AddU32(b,(uint)savedesp);
    b.Add(0xA3);AddU32(b,(uint)status); b.Add(0xFF);b.Add(0x05);AddU32(b,(uint)done); b.Add(0x9D);b.Add(0x61);
    b.Add(0xEB); int eb=b.Count; b.Add(0); b[eb]=(byte)(after-(eb+1)); return b.ToArray(); }
  static bool SafePatch(Process proc,byte[] patch){ for(int att=0;att<200;att++){ var hs=new List<IntPtr>(); foreach(ProcessThread t in proc.Threads){ IntPtr h=OpenThread(THREAD_SUSRES|THREAD_GETCTX,false,t.Id); if(h!=IntPtr.Zero){ SuspendThread(h); hs.Add(h);} } bool safe=true; foreach(var h in hs){ byte[] ctx=new byte[CTXSIZE]; PutU32(ctx,0,CONTEXT_CONTROL); if(GetThreadContext(h,ctx)){ uint eip=BitConverter.ToUInt32(ctx,EIPOFF); if(eip>=(uint)PE&&eip<(uint)(PE+5)){safe=false;break;} } } if(safe){ int w; bool ok=WriteProcessMemory(H,P(PE),patch,5,out w); foreach(var h in hs){ResumeThread(h);CloseHandle(h);} return ok; } foreach(var h in hs){ResumeThread(h);CloseHandle(h);} Thread.Sleep(2); } return false; }
  // Call func on each target on the main thread. parms = per-call bytes (same for all). Returns drained count.
  // PERSISTENT cave: allocate once and reuse for every order. The old build alloc'd+freed a fresh RWX
  // cave per order — a use-after-free race (a game thread could still be executing in the cave when we
  // freed it) and hundreds of alloc/free churn per match, a prime suspect for the cumulative GPF.
  // Layout: 0x000-0x400 order harness (zeroed each call) · 0x800+ say-string scratch (untouched by CallMain).
  static bool EnsureCave(){ if(Cave!=0) return true; IntPtr cave=VirtualAllocEx(H,IntPtr.Zero,0x1000,MEM_COMMIT|MEM_RESERVE,PAGE_RWX); if(cave==IntPtr.Zero) return false; Cave=(uint)cave.ToInt64(); return true; }
  static int CallMain(Process proc, List<long> targets, long func, byte[] parms){
    if(!EnsureCave()) return -1;
    long C=Cave; int w;
    byte[] zero=new byte[0x400]; WriteProcessMemory(H,P(C),zero,zero.Length,out w); W32(C+SIG,SIGVAL);
    byte[] gw=new byte[10]; Array.Copy(STOLEN,gw,5); gw[5]=0xE9; PutU32(gw,6,(uint)((PE+5)-((C+GATEWAY)+10))); WriteProcessMemory(H,P(C+GATEWAY),gw,gw.Length,out w);
    byte[] hk=BuildHook(C); WriteProcessMemory(H,P(C+HOOK),hk,hk.Length,out w);
    byte[] patch=new byte[5]; patch[0]=0xE9; PutU32(patch,1,(uint)((C+HOOK)-(PE+5)));
    if(!SafePatch(proc,patch)) return -1;   // keep the cave — it's persistent (freeing it here left Cave dangling)
    int okc=0; int fill=Math.Max(parms.Length,4);
    foreach(var obj in targets){ uint vt=U32(obj); if(vt<IMG_LO||vt>=IMG_HI) continue; byte[] pb=new byte[fill]; Array.Copy(parms,pb,Math.Min(parms.Length,fill)); WriteProcessMemory(H,P(C+PARMBUF),pb,fill,out w); uint d0=U32(C+DONE); W32(C+OBJ,(uint)obj); W32(C+FUNC,(uint)func); W32(C+PARMS,(uint)(C+PARMBUF)); W32(C+RESULT,0); W32(C+PENDING,1); int wt=0; while(wt<600){ Thread.Sleep(10); wt+=10; if(U32(C+DONE)!=d0){okc++;break;} } if(U32(C+PENDING)!=0)W32(C+PENDING,0); }
    SafePatch(proc,STOLEN); return okc;   // do NOT free — cave is persistent, reused next order
  }

  static byte[] PtrParm(long addr,int size){ byte[] b=new byte[Math.Max(size,4)]; PutU32(b,0,(uint)addr); return b; }
  static byte[] VecParm(float x,float y,float z,int size){ byte[] b=new byte[Math.Max(size,12)]; Array.Copy(BitConverter.GetBytes(x),0,b,0,4); Array.Copy(BitConverter.GetBytes(y),0,b,4,4); Array.Copy(BitConverter.GetBytes(z),0,b,8,4); return b; }

  // setname <who> <name> : rewrite the PRI.PlayerName FString (@ PRI+0x1DC) for the target bot(s).
  // who = team keyword or 0xPawn; PRI = Controller+0x1C8, Controller = Pawn+0x60. Plain data write, no hook.
  static string DoSetName(string[] a){
    var proc=PickGame(); if(proc==null) return Err("game not running");
    string who=a.Length>1?a[1].ToLowerInvariant():"geist"; string name=a.Length>2?a[2]:"Adam";
    List<long> pawns,ctrls; long human; WhoTargets(who,out pawns,out ctrls,out human);
    byte[] nb=Encoding.Unicode.GetBytes(name+"\0"); int cnt=name.Length+1; int done=0,w;
    foreach(var ctrl in ctrls){ uint pri=U32((long)ctrl+0x1C8); if(pri<0x100000||pri>0xF0000000) continue;
      IntPtr buf=VirtualAllocEx(H,IntPtr.Zero,(uint)nb.Length,MEM_COMMIT|MEM_RESERVE,PAGE_RWX); if(buf==IntPtr.Zero) continue;
      WriteProcessMemory(H,buf,nb,nb.Length,out w);
      W32((long)pri+0x1DC,(uint)buf.ToInt64()); W32((long)pri+0x1E0,(uint)cnt); W32((long)pri+0x1E4,(uint)cnt); done++; }
    return "{\"ok\":true,\"cmd\":\"setname\",\"name\":"+J(name)+",\"who\":"+J(who)+",\"set\":"+done+"}";
  }

  // ==== score / say ==========================================================
  // ---- class + property discovery (read-only walks over GObjects) ----
  static void BuildClsIdx(){ if(ClsIdx!=null) return; ClsIdx=new Dictionary<string,long>(); long count=U32(Hdr+4);
    for(long i=0;i<count;i++){ uint o=U32(GData+i*4); if(o==0)continue; uint vt=U32(o); if(vt<IMG_LO||vt>=IMG_HI)continue;
      if(ClassOf(o)!="Class")continue; string nm=NameField(o); if(!ClsIdx.ContainsKey(nm)) ClsIdx[nm]=o; } }
  static bool ChainHas(long cls,string name){ int hop=0; while(cls!=0&&hop++<24){ if(NameField((uint)cls)==name) return true; cls=U32(cls+0x3C); } return false; }   // super @ class+0x3C
  static HashSet<uint> ClassesDerivedFrom(string root){ BuildClsIdx(); var s=new HashSet<uint>(); foreach(var kv in ClsIdx) if(ChainHas(kv.Value,root)) s.Add((uint)kv.Value); return s; }

  // Resolve the byte offsets of named PRI/TeamInfo properties by reading the game's own UProperty
  // objects. SELF-CALIBRATING: the position of the Offset field inside a UProperty is unknown per
  // build, so it is derived from the one offset we know cold — PRI.PlayerName @ 0x1DC (proven by
  // setname) — then every other offset is read from the same position in its own UProperty.
  static readonly string[] PRI_PROPS={"Score","Deaths","Team","Kills","NumKills","Downs","DownButNotOuts","Revives","Executions","PointsScored","TakeDowns"};
  static readonly string[] TEAM_PROPS={"Score","TeamIndex"};
  static bool EnsureOffsets(out string err){ err=null;
    if(POff.ContainsKey("PRI.Score")&&POff.ContainsKey("TEAM.Score")&&PropOffPos>=0) return true;
    BuildClsIdx();
    if(!ClsIdx.ContainsKey("PlayerReplicationInfo")||!ClsIdx.ContainsKey("TeamInfo")){ err="core classes not found (not in a match yet?)"; return false; }
    var priChain=ClassesDerivedFrom("PlayerReplicationInfo"); var teamChain=ClassesDerivedFrom("TeamInfo");
    var priProps=new Dictionary<string,long>(); var teamProps=new Dictionary<string,long>(); long playerNameProp=0;
    long count=U32(Hdr+4);
    for(long i=0;i<count;i++){ uint o=U32(GData+i*4); if(o==0)continue; uint vt=U32(o); if(vt<IMG_LO||vt>=IMG_HI)continue;
      uint outer=U32((long)o+0x28); if(outer==0)continue;
      bool inPri=priChain.Contains(outer), inTeam=teamChain.Contains(outer); if(!inPri&&!inTeam)continue;
      string cls=ClassOf(o); if(cls.IndexOf("Property")<0)continue; string nm=NameField(o);
      if(inPri){ if(nm=="PlayerName"&&playerNameProp==0)playerNameProp=o;
        else for(int k=0;k<PRI_PROPS.Length;k++) if(PRI_PROPS[k]==nm&&!priProps.ContainsKey(nm)){ priProps[nm]=o; break; } }
      if(inTeam) for(int k=0;k<TEAM_PROPS.Length;k++) if(TEAM_PROPS[k]==nm&&!teamProps.ContainsKey(nm)){ teamProps[nm]=o; break; } }
    if(playerNameProp==0){ err="PlayerName property not found"; return false; }
    if(PropOffPos<0){ var buf=new byte[0x100]; int rd; ReadProcessMemory(H,P(playerNameProp),buf,0x100,out rd);
      for(int pos=0x30;pos+4<=rd;pos+=4){ if(BitConverter.ToUInt32(buf,pos)!=0x1DC)continue;
        bool ok=true; long scp;   // a candidate position must also give the Score property a sane offset
        if(priProps.TryGetValue("Score",out scp)){ uint so=U32(scp+pos); if(so<0x40||so>0x2000||(so&3)!=0) ok=false; }
        if(ok){ PropOffPos=pos; break; } }
      if(PropOffPos<0){ err="offset calibration failed (PlayerName UProperty holds no 0x1DC)"; return false; } }
    foreach(var kv in priProps){ string t=ClassOf((uint)kv.Value); POff["PRI."+kv.Key]=new int[]{ (int)U32(kv.Value+PropOffPos), t=="FloatProperty"?0:(t=="IntProperty"?1:2) }; }
    foreach(var kv in teamProps){ string t=ClassOf((uint)kv.Value); POff["TEAM."+kv.Key]=new int[]{ (int)U32(kv.Value+PropOffPos), t=="FloatProperty"?0:(t=="IntProperty"?1:2) }; }
    if(!POff.ContainsKey("PRI.Score")||!POff.ContainsKey("TEAM.Score")){ err="Score offsets unresolved"; return false; }
    return true; }

  static string ReadFStr(long addr){ uint p=U32(addr); uint n=U32(addr+4); if(p<0x10000||n==0||n>256) return ""; var b=new byte[(n-1)*2]; int rd; if(b.Length==0||!ReadProcessMemory(H,P(p),b,b.Length,out rd)) return ""; var sb=new StringBuilder(); for(int i=0;i+1<rd;i+=2){ char c=(char)(b[i]|(b[i+1]<<8)); if(c==0)break; sb.Append(c);} return sb.ToString(); }
  static double PropVal(long obj,int[] ot){ if(ot==null||ot[0]<=0) return 0; long a=obj+ot[0]; if(ot[1]==0) return (double)F32(a); return (double)(int)U32(a); }
  static string Num(double d){ return d.ToString("0.##",CultureInfo.InvariantCulture); }

  // score: the real scoreboard, read-only — team scores (rounds won in Warzone) + per-player rows.
  static string DoScore(){
    var proc=PickGame(); if(proc==null) return Err("game not running");
    string err; if(!EnsureOffsets(out err)) return Err("score: "+err);
    if(PriCls==null) PriCls=ClassesDerivedFrom("PlayerReplicationInfo");
    if(TeamCls==null) TeamCls=ClassesDerivedFrom("TeamInfo");
    int[] oScore=POff["PRI.Score"]; int[] oDeaths; POff.TryGetValue("PRI.Deaths",out oDeaths);
    int[] oTeam; POff.TryGetValue("PRI.Team",out oTeam);
    int[] oTScore=POff["TEAM.Score"]; int[] oTIdx; POff.TryGetValue("TEAM.TeamIndex",out oTIdx);
    long count=U32(Hdr+4); var players=new List<string>(); var teams=new List<string>();
    var priRows=new List<long>(); var teamRows=new List<long>(); var humanPris=new HashSet<uint>();
    for(long i=0;i<count;i++){ uint o=U32(GData+i*4); if(o==0)continue; uint vt=U32(o); if(vt<IMG_LO||vt>=IMG_HI)continue;
      uint cp=U32((long)o+0x34);
      if(PriCls.Contains(cp)){ if(!NameField(o).StartsWith("Default__")) priRows.Add(o); continue; }
      if(TeamCls.Contains(cp)){ if(!NameField(o).StartsWith("Default__")) teamRows.Add(o); continue; }
      if(ClassOf(o)=="WarPC"){ uint pri=U32((long)o+0x1C8); if(pri>0x100000) humanPris.Add(pri); } }
    foreach(long pri in priRows){ string nm=ReadFStr(pri+0x1DC); double sc=PropVal(pri,oScore), dt=PropVal(pri,oDeaths);
      int ti=-1; if(oTeam!=null&&oTeam[0]>0&&oTIdx!=null){ uint tobj=U32(pri+oTeam[0]); if(tobj>0x100000) ti=(int)PropVal(tobj,oTIdx); }
      var ex=new StringBuilder();
      foreach(string k in PRI_PROPS){ if(k=="Score"||k=="Deaths"||k=="Team")continue; int[] ot; if(!POff.TryGetValue("PRI."+k,out ot))continue; if(ex.Length>0)ex.Append(","); ex.Append("\""+k+"\":"+Num(PropVal(pri,ot))); }
      players.Add("{\"name\":"+J(nm)+",\"team\":"+ti+",\"score\":"+Num(sc)+",\"deaths\":"+Num(dt)+(humanPris.Contains((uint)pri)?",\"human\":true":"")+(ex.Length>0?",\"extra\":{"+ex+"}":"")+"}"); }
    foreach(long tm in teamRows){ int ti=oTIdx!=null?(int)PropVal(tm,oTIdx):-1;
      teams.Add("{\"index\":"+ti+",\"score\":"+Num(PropVal(tm,oTScore))+"}"); }
    return "{\"ok\":true,\"teams\":["+string.Join(",",teams.ToArray())+"],\"players\":["+string.Join(",",players.ToArray())+"]}"; }

  // kd: a CHEAP kill/death poll — per-team total deaths + the human's own deaths, read from a CACHED PRI
  // list so it does NO full-GObjects walk on repeat calls (the score command's ~164k-object scan was too
  // heavy to poll often). Rebuilds the cache only when empty or a cached PRI's vtable goes invalid. Lets the
  // bridge poll K/D every ~1.5s for near-instant reactions without loading the game.
  static string DoKd(){
    var proc=PickGame(); if(proc==null) return Err("game not running");
    string err; if(!EnsureOffsets(out err)) return Err("kd: "+err);
    if(PriCls==null) PriCls=ClassesDerivedFrom("PlayerReplicationInfo");
    int[] oDeaths; if(!POff.TryGetValue("PRI.Deaths",out oDeaths)||oDeaths[0]<=0) return Err("no deaths offset");
    int[] oTeam; POff.TryGetValue("PRI.Team",out oTeam); int[] oTIdx; POff.TryGetValue("TEAM.TeamIndex",out oTIdx);
    bool rebuild = KdPris==null || KdHumanPri==0;
    if(!rebuild){ uint hv=U32(KdHumanPri); if(hv<IMG_LO||hv>=IMG_HI) rebuild=true; else foreach(var p in KdPris){ uint v=U32(p); if(v<IMG_LO||v>=IMG_HI){ rebuild=true; break; } } }
    if(rebuild){ KdPris=new List<long>(); KdHumanPri=0; KdHumanTeam=-1; long count=U32(Hdr+4);
      for(long i=0;i<count;i++){ uint o=U32(GData+i*4); if(o==0)continue; uint vt=U32(o); if(vt<IMG_LO||vt>=IMG_HI)continue; uint cp=U32((long)o+0x34);
        if(PriCls.Contains(cp)){ if(!NameField(o).StartsWith("Default__")) KdPris.Add(o); continue; }
        if(ClassOf(o)=="WarPC"){ uint pri=U32((long)o+0x1C8); if(pri>0x100000) KdHumanPri=pri; } }
      if(KdHumanPri!=0 && oTeam!=null && oTeam[0]>0 && oTIdx!=null){ uint tobj=U32(KdHumanPri+oTeam[0]); if(tobj>0x100000) KdHumanTeam=(int)PropVal(tobj,oTIdx); } }
    var teams=new Dictionary<int,double>();
    foreach(var pri in KdPris){ double d=PropVal(pri,oDeaths); int ti=-1; if(oTeam!=null&&oTeam[0]>0&&oTIdx!=null){ uint tobj=U32(pri+oTeam[0]); if(tobj>0x100000) ti=(int)PropVal(tobj,oTIdx); } if(ti>=0){ if(!teams.ContainsKey(ti))teams[ti]=0; teams[ti]+=d; } }
    double humanD = KdHumanPri!=0?PropVal(KdHumanPri,oDeaths):0;
    var sb=new StringBuilder("{\"ok\":true,\"humanTeam\":"+KdHumanTeam+",\"humanDeaths\":"+Num(humanD)+",\"teams\":[");
    bool first=true; foreach(var kv in teams){ if(!first)sb.Append(","); first=false; sb.Append("{\"team\":"+kv.Key+",\"deaths\":"+Num(kv.Value)+"}"); }
    sb.Append("]}"); return sb.ToString(); }

  // FName reverse lookup (linear scan of GNames, cached — table order is per-process load order)
  static long FindName(string want){ long cached; if(NameIdx.TryGetValue(want,out cached)) return cached;
    const int CH=16384;
    for(long b=0;b<300000;b+=CH){ var buf=new byte[CH*4]; int rd; if(!ReadProcessMemory(H,P(GNames+b*4),buf,buf.Length,out rd)||rd<4) break;
      for(int k=0;k*4+3<rd;k++){ uint e=BitConverter.ToUInt32(buf,k*4); if(e==0)continue;
        var nb=new byte[64]; int r2; if(!ReadProcessMemory(H,P((long)e+0x10),nb,64,out r2)||r2<2)continue;
        bool match=true; int ci=0; for(;ci<want.Length;ci++){ int bi=ci*2; if(bi+1>=r2||((char)(nb[bi]|(nb[bi+1]<<8)))!=want[ci]){match=false;break;} }
        if(match&&want.Length*2+1<r2&&(nb[want.Length*2]|(nb[want.Length*2+1]<<8))!=0) match=false;   // must be null-terminated exactly here
        if(match){ NameIdx[want]=b+k; return b+k; } } }
    NameIdx[want]=-1; return -1; }

  static long FindGameInfo(){ if(GameInfoObj!=0){ uint vt=U32(GameInfoObj); if(vt>=IMG_LO&&vt<IMG_HI) return GameInfoObj; GameInfoObj=0; }
    var g=ClassesDerivedFrom("GameInfo"); if(g.Count==0) return 0; long count=U32(Hdr+4);
    for(long i=0;i<count;i++){ uint o=U32(GData+i*4); if(o==0)continue; uint vt=U32(o); if(vt<IMG_LO||vt>=IMG_HI)continue;
      uint cp=U32((long)o+0x34); if(!g.Contains(cp))continue; if(NameField(o).StartsWith("Default__"))continue; GameInfoObj=o; return o; }
    return 0; }

  // say <who|none> <text...> : Adam speaks in-game — GameInfo.Broadcast(senderCtrl, text, 'Say') on the
  // main thread. who picks which of his bots "says" it (its PRI already carries the Adam gamertag via
  // setname); none/- broadcasts with no sender. Parms: Actor(4) + FString(12) + FName(8) = 24 bytes;
  // the wide string lives at cave+0x800, which CallMain's 0x400-byte zeroing never touches.
  static string DoSay(string[] a){
    var proc=PickGame(); if(proc==null) return Err("game not running");
    if(a.Length<3) return Err("say <who|none> <text>");
    string who=a[1].ToLowerInvariant(); string text=string.Join(" ",a,2,a.Length-2); if(text.Length>200)text=text.Substring(0,200);
    long f; if(!GetFn("GameInfo.Broadcast",out f)) return Err("no broadcast fn");
    long gi=FindGameInfo(); if(gi==0) return Err("no live GameInfo");
    long sender=0;
    if(who!="none"&&who!="-"){ List<long> pawns,ctrls; long human; WhoTargets(who,out pawns,out ctrls,out human);
      foreach(var c in ctrls){ if(AlivePawn(U32((long)c+0x1C4))){ sender=c; break; } }
      if(sender==0&&ctrls.Count>0) sender=ctrls[0]; }
    long say=FindName("Say"); if(say<0) say=0;   // 'Say' should exist in any match; None otherwise
    lock(HookLock){
      if(!EnsureCave()) return Err("cave alloc failed");
      byte[] wb=Encoding.Unicode.GetBytes(text+"\0"); int w;
      WriteProcessMemory(H,P(Cave+0x800),wb,wb.Length,out w);
      var pb=new byte[24];
      PutU32(pb,0,(uint)sender);
      PutU32(pb,4,(uint)(Cave+0x800)); PutU32(pb,8,(uint)(text.Length+1)); PutU32(pb,12,(uint)(text.Length+1));
      PutU32(pb,16,(uint)say); PutU32(pb,20,0);
      var tg=new List<long>(); tg.Add(gi);
      int n=CallMain(proc,tg,f,pb);
      return "{\"ok\":true,\"cmd\":\"say\",\"sender\":\"0x"+sender.ToString("X")+"\",\"type\":"+say+",\"drained\":"+n+"}"; } }

  // saymsg <text...> : fallback comms path — print straight to the human's HUD via WarPC.ClientMessage.
  static string DoSayMsg(string[] a){
    var proc=PickGame(); if(proc==null) return Err("game not running");
    if(a.Length<2) return Err("saymsg <text>");
    string text=string.Join(" ",a,1,a.Length-1); if(text.Length>200)text=text.Substring(0,200);
    long f; if(!GetFn("PlayerController.ClientMessage",out f)) return Err("no clientmessage fn");
    long hp=FindHuman(); if(hp==0) return Err("no human pawn"); uint hc=U32(hp+0x60); if(hc<0x100000) return Err("no human controller");
    lock(HookLock){
      if(!EnsureCave()) return Err("cave alloc failed");
      byte[] wb=Encoding.Unicode.GetBytes(text+"\0"); int w;
      WriteProcessMemory(H,P(Cave+0x800),wb,wb.Length,out w);
      var pb=new byte[24];   // FString(12) + FName Type=None(8) + float MsgLifeTime=0(4)
      PutU32(pb,0,(uint)(Cave+0x800)); PutU32(pb,4,(uint)(text.Length+1)); PutU32(pb,8,(uint)(text.Length+1));
      var tg=new List<long>(); tg.Add((long)hc);
      int n=CallMain(proc,tg,f,pb);
      return "{\"ok\":true,\"cmd\":\"saymsg\",\"drained\":"+n+"}"; } }

  static string DoOrder(string[] a){
    var proc=PickGame(); if(proc==null) return "{\"ok\":false,\"err\":\"game not running\"}";
    string intent=a.Length>1?a[1].ToLowerInvariant():"";
    lock(HookLock){
    if(intent=="smoke"){ string steam=a.Length>2?a[2].ToLowerInvariant():"all"; long onePawn = steam.StartsWith("0x") ? PHex(steam) : 0; var objs=new List<long>(); long count=U32(Hdr+4); for(long i=0;i<count;i++){ uint o=U32(GData+i*4); if(o==0)continue; uint vt=U32(o); if(vt<IMG_LO||vt>=IMG_HI)continue; if(ClassOf(o)!="Weap_SmokeGrenade")continue; if(NameField(o).StartsWith("Default__"))continue; uint owner=U32((long)o+0x60); if(!AlivePawn(owner))continue; if(onePawn!=0){ if(owner!=(uint)onePawn)continue; } else if(steam!="all"){ if(owner==0)continue; string ot=Team(ClassOf(owner)); string tt=(ot=="COG")?"cog":(ot=="GEIST"?"geist":"?"); if(tt!=steam)continue; } objs.Add(o); } long f; if(!Fn.TryGetValue("Weap_SmokeGrenade.ThrowGrenade",out f)) return Err("no throw fn"); int n=CallMain(proc,objs,f,new byte[4]); return "{\"ok\":true,\"intent\":\"smoke\",\"team\":\""+steam+"\",\"targets\":"+objs.Count+",\"drained\":"+n+"}"; }
    string team=a.Length>2?a[2].ToLowerInvariant():"enemy"; List<long> pawns,ctrls; long human; WhoTargets(team,out pawns,out ctrls,out human);
    // only order pawns/controllers whose pawn is alive & valid (avoid crashing on dead/respawning bots)
    pawns.RemoveAll(p => !AlivePawn(p));
    ctrls.RemoveAll(c => !AlivePawn(U32(c+0x1C4)));
    if(intent=="focusfire"){ long tgt=ResolveTarget(a,3,human); if(!AlivePawn(tgt)) return "{\"ok\":true,\"intent\":\"focusfire\",\"target\":\"0x"+tgt.ToString("X")+"\",\"ctrls\":"+ctrls.Count+",\"drained\":0,\"skipped\":\"target not a live pawn\"}"; long f; if(!Fn.TryGetValue("WarAI_Drone.SetEnemy",out f))return Err("no setenemy"); int n=CallMain(proc,ctrls,f,PtrParm(tgt,4)); return "{\"ok\":true,\"intent\":\"focusfire\",\"target\":\"0x"+tgt.ToString("X")+"\",\"ctrls\":"+ctrls.Count+",\"drained\":"+n+"}"; }
    if(intent=="melee"){ long f; if(!Fn.TryGetValue("WarPawn.StartMeleeAttack",out f))return Err("no melee"); int n=CallMain(proc,pawns,f,new byte[4]); return "{\"ok\":true,\"intent\":\"melee\",\"pawns\":"+pawns.Count+",\"drained\":"+n+"}"; }
    if(intent=="charge"){ long f; if(!Fn.TryGetValue("WarPawn.Charge",out f))return Err("no charge"); int n=CallMain(proc,pawns,f,new byte[4]); return "{\"ok\":true,\"intent\":\"charge\",\"pawns\":"+pawns.Count+",\"drained\":"+n+"}"; }
    if(intent=="moveto"){ long goal=ResolveTarget(a,3,human); if(!AlivePawn(goal)) return "{\"ok\":true,\"intent\":\"moveto\",\"goal\":\"0x"+goal.ToString("X")+"\",\"ctrls\":"+ctrls.Count+",\"drained\":0,\"skipped\":\"goal not a live pawn\"}"; long f; if(!Fn.TryGetValue("WarAI_Drone.SetMoveGoal",out f))return Err("no movegoal"); int n=CallMain(proc,ctrls,f,PtrParm(goal,20)); return "{\"ok\":true,\"intent\":\"moveto\",\"goal\":\"0x"+goal.ToString("X")+"\",\"ctrls\":"+ctrls.Count+",\"drained\":"+n+"}"; }
    if(intent=="movepoint"){ if(a.Length<6)return Err("movepoint needs x y z"); float x=float.Parse(a[3]),y=float.Parse(a[4]),z=float.Parse(a[5]); long f; if(!Fn.TryGetValue("WarAI_Drone.SetMovePoint",out f))return Err("no movepoint"); int n=CallMain(proc,ctrls,f,VecParm(x,y,z,28)); return "{\"ok\":true,\"intent\":\"movepoint\",\"pos\":["+x+","+y+","+z+"],\"ctrls\":"+ctrls.Count+",\"drained\":"+n+"}"; }
    return Err("unknown intent "+intent);
    }
  }
  static long ResolveTarget(string[] a,int idx,long human){ if(a.Length>idx){ string t=a[idx]; if(t=="player"||t=="human")return human; if(t.StartsWith("0x"))return PHex(t); } return human; }
  static string Err(string m){ return "{\"ok\":false,\"err\":"+J(m)+"}"; }

  static void HoldLoop(){ var spec=HoldSpec.Split(' '); while(HoldRun){ try{ DoOrder(spec); }catch{} Thread.Sleep(HoldMs); } }   // re-assert at HoldMs; DoOrder now validates the target each pass so a stale addr is skipped, not hammered

  static void Main(string[] args){
    int port = args.Length>0 ? int.Parse(args[0]) : 8099;
    string err; if(!Resolve(out err)){ Console.WriteLine("resolve at start: "+err+" (will retry on demand)"); }
    else Console.WriteLine("resolved pid="+Pid+" PE=0x"+PE.ToString("X")+" fns="+Fn.Count);
    new Thread(ResolveWatchdog){IsBackground=true}.Start();   // self-heal fns=0 on a fresh game launch
    var lis=new TcpListener(IPAddress.Any,port); lis.Start(); Console.WriteLine("GearsAgent listening on 0.0.0.0:"+port);
    while(true){ var cli=lis.AcceptTcpClient(); ThreadPool.QueueUserWorkItem(_=>Handle(cli)); }
  }
  static void Handle(TcpClient cli){ try{ using(var ns=cli.GetStream()){ var rd=new StreamReader(ns); var wr=new StreamWriter(ns); wr.AutoFlush=true; string line; while((line=rd.ReadLine())!=null){ string reply; try{ reply=Dispatch(line.Trim()); }catch(Exception ex){ reply="{\"ok\":false,\"err\":"+J(ex.Message)+"}"; } wr.WriteLine(reply); } } }catch{} }
  static string Dispatch(string line){ if(line.Length==0)return "{\"ok\":true}"; var a=line.Split(new[]{' '},StringSplitOptions.RemoveEmptyEntries); string cmd=a[0].ToLowerInvariant();
    // playwav needs no game/memory access — play audio even at the menu or with the game closed (voice testing).
    if(cmd=="playwav"){ if(a.Length<2) return Err("playwav <path>"); string wp=string.Join(" ",a,1,a.Length-1);
      try{ bool ok=PlaySound(wp,IntPtr.Zero,SND_FILENAME|SND_ASYNC|SND_NODEFAULT); return "{\"ok\":"+(ok?"true":"false")+",\"cmd\":\"playwav\"}"; }catch(Exception ex){ return Err("playwav: "+ex.Message); } }
    string e; if(!EnsureLive(out e)) return Err(e);
    if(cmd=="ping") return "{\"ok\":true,\"pid\":"+Pid+"}";
    if(cmd=="resolve"){ if(LockedResolve(out e)) return "{\"ok\":true,\"pid\":"+Pid+",\"fns\":"+Fn.Count+"}"; return Err(e); }
    if(cmd=="perceive") return Perceive();
    if(cmd=="score") return DoScore();
    if(cmd=="kd") return DoKd();
    if(cmd=="say") return DoSay(a);
    if(cmd=="saymsg") return DoSayMsg(a);
    if(cmd=="order") return DoOrder(a);
    if(cmd=="setname") return DoSetName(a);
    if(cmd=="hold"){ if(a.Length>1&&a[1].ToLowerInvariant()=="off"){ HoldRun=false; return "{\"ok\":true,\"hold\":\"off\"}"; } HoldSpec=string.Join(" ",a,0,a.Length).Replace("hold ","order "); HoldRun=true; if(HoldThread==null||!HoldThread.IsAlive){ HoldThread=new Thread(HoldLoop); HoldThread.IsBackground=true; HoldThread.Start(); } return "{\"ok\":true,\"hold\":"+J(HoldSpec)+"}"; }
    return Err("unknown cmd "+cmd);
  }
}

