import torch,sys; from net import *
m=Net((16,28,44,72,112)); m.load_state_dict(torch.load(sys.argv[1],map_location="cpu")); export(m,sys.argv[2],96,192)
