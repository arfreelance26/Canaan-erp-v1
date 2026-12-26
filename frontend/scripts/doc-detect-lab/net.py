import torch,torch.nn as nn,torch.nn.functional as F
def cb(i,o,k=3,s=1,g=1,d=1): return nn.Sequential(nn.Conv2d(i,o,k,s,(k//2)*d,groups=g,dilation=d,bias=False),nn.BatchNorm2d(o),nn.ReLU(inplace=True))
class DS(nn.Module):          # depthwise + pointwise, with a shortcut when it fits
    def __init__(s,i,o,st=1,d=1): super().__init__(); s.a=cb(i,i,3,st,i,d); s.b=cb(i,o,1); s.r=(i==o and st==1)
    def forward(s,x): y=s.b(s.a(x)); return x+y if s.r else y
class Net(nn.Module):
    """Picture in (3 x H x W, long side 160), at half size out: the paper meant (mask), and its border."""
    def __init__(s,c=(12,20,32,56,80)):
        super().__init__(); a,b,d,e,f=c
        s.e1=cb(3,a,3,2); s.e2=nn.Sequential(DS(a,b,2),DS(b,b)); s.e3=nn.Sequential(DS(b,d,2),DS(d,d)); s.e4=nn.Sequential(DS(d,e,2),DS(e,e),DS(e,e,1,2),DS(e,e)); s.e5=nn.Sequential(DS(e,f,2),DS(f,f),DS(f,f,1,2),DS(f,f))
        s.g=cb(f,f,1); s.u4=DS(f+e,e); s.u3=DS(e+d,d); s.u2=DS(d+b,b); s.u1=DS(b+a,16); s.o=nn.Conv2d(16,2,1)
    def forward(s,x):
        a=s.e1(x); b=s.e2(a); d=s.e3(b); e=s.e4(d); f=s.e5(e); f=f+s.g(f.mean((2,3),keepdim=True)).expand_as(f) if s.training else f+s.g(F.avg_pool2d(f,(f.shape[2],f.shape[3])))
        up=lambda t:F.interpolate(t,scale_factor=2,mode="nearest")
        y=s.u4(torch.cat([up(f),e],1)); y=s.u3(torch.cat([up(y),d],1)); y=s.u2(torch.cat([up(y),b],1)); y=s.u1(torch.cat([up(y),a],1)); return s.o(y)
def fuse(m):
    m.eval(); 
    for c in m.modules():
        if isinstance(c,nn.Sequential) and len(c)==3 and isinstance(c[1],nn.BatchNorm2d): c[0]=torch.nn.utils.fuse_conv_bn_eval(c[0],c[1]); c[1]=nn.Identity()
    return m
def export(m,path,h,w): torch.onnx.export(fuse(m),torch.zeros(1,3,h,w),path,opset_version=11,input_names=["x"],output_names=["y"],do_constant_folding=True,dynamo=False)
if __name__=="__main__":
    import copy; m=Net(); print("parameters",sum(p.numel() for p in m.parameters())); export(copy.deepcopy(m),"net_w.onnx",96,160); export(copy.deepcopy(m),"net_t.onnx",160,96)
